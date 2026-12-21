//! Port of jsbarevi's `src/engine/ex.js` (the `:` line and regex contract).
//!
//! Rust's `regex` is used where jsbarevi used JS RegExp. The Vim-specific
//! translation/refusal rules are kept. Look-behind forms unsupported by the Rust
//! engine are approximated by `\b` where they mean word boundaries.

use regex::{Captures, Regex, RegexBuilder};

use super::buffer as b;
use super::engine::Engine;

const REFUSE: &[(&str, &str)] = &[
    ("\\zs", "\\zs (match start) has no regex equivalent"),
    ("\\ze", "\\ze (match end) has no regex equivalent"),
    ("\\%(", "\\%( non-capturing groups have no equivalent; use (?: )"),
    ("\\%[", "\\%[ has no equivalent"),
    ("\\@!", "\\@! has no equivalent; use a negative lookahead"),
    ("\\@<=", "\\@<= has no equivalent; use a lookbehind"),
    ("\\@<!", "\\@<! has no equivalent; use a negative lookbehind"),
    ("\\{-", "\\{- non-greedy has no equivalent; use *? or +?"),
    ("\\v", "\\v (very magic) is not supported"),
    ("\\m", "\\m (magic) is not supported; the default is the only mode"),
    ("\\M", "\\M (nomagic) is not supported"),
    ("\\V", "\\V (very nomagic) is not supported"),
];

fn posix_class_error(pattern: &str) -> Option<String> {
    let start = pattern.find("[[:")?;
    let rest = &pattern[start + 3..];
    let end = rest.find(":]")?;
    let name = &rest[..end];
    let suggested = match name {
        "space" => "\\s",
        "alpha" | "alnum" => "\\w",
        "digit" => "\\d",
        "lower" => "a-z",
        "upper" => "A-Z",
        _ => "…",
    };
    Some(format!("[[:{name}]] is a POSIX class and is not supported; use {suggested}"))
}

/// Translate one Vim pattern into a Rust-regex source.
pub fn translate_pattern(pattern: &str) -> Result<String, String> {
    for (needle, why) in REFUSE {
        if pattern.contains(needle) {
            return Err((*why).to_owned());
        }
    }
    if let Some(err) = posix_class_error(pattern) {
        return Err(err);
    }
    let mut out = String::with_capacity(pattern.len());
    let chars: Vec<char> = pattern.chars().collect();
    let mut i = 0;
    let mut in_bracket = false;
    while i < chars.len() {
        let c = chars[i];
        if c == '\\' {
            let n = chars.get(i + 1).copied();
            if in_bracket {
                out.push(c);
                if let Some(n) = n {
                    out.push(n);
                    i += 2;
                } else {
                    i += 1;
                }
                continue;
            }
            match n {
                Some('+') => out.push('+'),
                Some('?') | Some('=') => out.push('?'),
                Some('(') => out.push('('),
                Some(')') => out.push(')'),
                Some('|') => out.push('|'),
                Some('{') => out.push('{'),
                Some('}') => out.push('}'),
                Some('<' | '>') => out.push_str("\\b"),
                Some(n) => {
                    out.push('\\');
                    out.push(n);
                }
                None => out.push('\\'),
            }
            i += 2;
            continue;
        }
        if c == '[' && !in_bracket {
            in_bracket = true;
        } else if c == ']' && in_bracket {
            in_bracket = false;
        }
        out.push(c);
        i += 1;
    }
    Ok(out)
}

pub fn compile_pattern(pattern: &str, ignorecase: bool) -> Result<Regex, String> {
    let source = translate_pattern(pattern)?;
    RegexBuilder::new(&source)
        .case_insensitive(ignorecase)
        .build()
        .map_err(|err| format!("invalid pattern: {err}"))
}

/// Walk a Vim replacement string, expanding `&`, `\0`, `\1`..`\9`, `\n`, `\r`,
/// `\&`, `\\` using Rust capture groups.
fn expand_replacement(replacement: &str, caps: &Captures<'_>, whole: &str) -> String {
    let chars: Vec<char> = replacement.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c == '&' {
            out.push_str(whole);
            i += 1;
            continue;
        }
        if c == '\\' {
            let Some(&n) = chars.get(i + 1) else {
                out.push('\\');
                i += 1;
                continue;
            };
            if n.is_ascii_digit() {
                if n == '0' {
                    out.push_str(whole);
                } else if let Ok(idx) = n.to_string().parse::<usize>()
                    && let Some(m) = caps.get(idx)
                {
                    out.push_str(m.as_str());
                }
                i += 2;
                continue;
            }
            match n {
                'n' | 'r' => out.push('\n'),
                '&' => out.push('&'),
                '\\' => out.push('\\'),
                other => out.push(other),
            }
            i += 2;
            continue;
        }
        out.push(c);
        i += 1;
    }
    out
}

fn split_range_spec(spec: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut in_pattern: Option<char> = None;
    for ch in spec.chars() {
        if let Some(p) = in_pattern {
            cur.push(ch);
            if ch == p {
                in_pattern = None;
            }
            continue;
        }
        if ch == '/' || ch == '?' {
            in_pattern = Some(ch);
            cur.push(ch);
            continue;
        }
        if ch == ',' || ch == ';' {
            out.push(cur);
            cur = String::new();
            continue;
        }
        cur.push(ch);
    }
    out.push(cur);
    out
}

/// Resolve a Vim range spec into 0-based inclusive `(first, last)` lines.
pub fn resolve_range(engine: &Engine, spec: &str) -> Result<(usize, usize), String> {
    let text = engine.text();
    let cur_line = b::line_number(text, engine.cursor());
    let last_line = b::line_count(text).saturating_sub(1);
    if spec.trim().is_empty() {
        return Ok((cur_line, cur_line));
    }
    if spec.trim() == "%" {
        return Ok((0, last_line));
    }
    let parts = split_range_spec(spec);
    let address = |raw: &str, def: usize| -> Result<usize, String> {
        let a = raw.trim();
        if a.is_empty() {
            return Ok(def);
        }
        if a == "." {
            return Ok(cur_line);
        }
        if a == "$" {
            return Ok(last_line);
        }
        if a.chars().all(|c| c.is_ascii_digit()) {
            return Ok(a.parse::<usize>().unwrap_or(0).saturating_sub(1));
        }
        if a.len() == 2 && a.starts_with('\'') {
            let key = a[1..].to_owned();
            return Ok(engine.marks.get(&key).map_or(def, |&mk| b::line_number(text, mk)));
        }
        if a.starts_with('/') || a.starts_with('?') {
            let dir = a.as_bytes()[0] as char;
            let inner = &a[1..a.len().saturating_sub(1)];
            let pat = if inner.is_empty() { engine.last_search.as_deref() } else { Some(inner) };
            let Some(pat) = pat else { return Err("no previous search pattern".into()) };
            let re = compile_pattern(pat, engine.options.ignorecase)?;
            if dir == '/' {
                let from = b::line_offset(text, cur_line + 1).min(text.len());
                let m = re.find(&text[from..]).ok_or_else(|| format!("pattern not found: {pat}"))?;
                return Ok(b::line_number(text, from + m.start()));
            }
            let before_end = b::line_offset(text, cur_line).min(text.len());
            let before = &text[..before_end];
            let found = re.find_iter(before).last().map(|m| m.start());
            let Some(found) = found else { return Err(format!("pattern not found: {pat}")) };
            return Ok(b::line_number(text, found));
        }
        if (a.starts_with('+') || a.starts_with('-')) && a[1..].chars().all(|c| c.is_ascii_digit()) {
            let delta = a[1..].parse::<isize>().unwrap_or(0);
            let signed = if a.starts_with('-') { -delta } else { delta };
            let n = cur_line as isize + signed;
            return Ok(n.clamp(0, last_line as isize) as usize);
        }
        Err(format!("invalid address: {a}"))
    };
    if parts.len() == 1 {
        let n = address(&parts[0], cur_line)?;
        return Ok((n, n));
    }
    let a = address(&parts[0], cur_line)?;
    let def_b = if parts[0].is_empty() { a } else { cur_line };
    let b_line = address(&parts[1], def_b)?;
    Ok((a.min(b_line), a.max(b_line)))
}

pub struct ParsedEx {
    pub range: String,
    pub cmd: String,
    pub bang: bool,
    pub args: String,
}

pub fn parse_ex(line: &str) -> ParsedEx {
    let re = Regex::new(r#"^([%$.,;0-9'/?+\-]*)([a-zA-Z]+|!|=|&|<|>|~|#|@|\*)(!?)([\s\S]*)$"#).unwrap();
    let Some(caps) = re.captures(line) else {
        return ParsedEx { range: String::new(), cmd: String::new(), bang: false, args: String::new() };
    };
    ParsedEx {
        range: caps.get(1).map_or("", |m| m.as_str()).to_owned(),
        cmd: caps.get(2).map_or("", |m| m.as_str()).to_owned(),
        bang: caps.get(3).is_some_and(|m| m.as_str() == "!"),
        args: caps.get(4).map_or("", |m| m.as_str()).trim_start().to_owned(),
    }
}

fn option_key(name: &str) -> Option<&'static str> {
    match name {
        "ai" | "autoindent" => Some("autoindent"),
        "et" | "expandtab" => Some("expandtab"),
        "ic" | "ignorecase" => Some("ignorecase"),
        "scs" | "smartcase" => Some("smartcase"),
        "sm" | "showmatch" => Some("showmatch"),
        "flash" | "fl" => Some("flash"),
        "ts" | "tabstop" => Some("tabstop"),
        "sw" | "shiftwidth" => Some("shiftwidth"),
        _ => None,
    }
}

pub fn apply_set(engine: &mut Engine, args: &str) -> ExResult {
    let mut notes = Vec::new();
    for raw in args.split_whitespace().filter(|s| !s.is_empty()) {
        let (name, value) = match raw.split_once('=') {
            Some((n, v)) if !v.is_empty() && v.chars().all(|c| c.is_ascii_digit()) => (n, Some(v.parse::<usize>().unwrap_or(0))),
            Some(_) => return ExResult::err(format!("invalid option: {raw}")),
            None => (raw, None),
        };
        let negated = name.starts_with("no");
        let key = option_key(if negated { &name[2..] } else { name });
        let Some(key) = key else {
            return ExResult::err(format!("unknown option: {name}"));
        };
        match (key, value) {
            ("autoindent", Some(v)) => engine.options.autoindent = v != 0,
            ("expandtab", Some(v)) => engine.options.expandtab = v != 0,
            ("ignorecase", Some(v)) => engine.options.ignorecase = v != 0,
            ("smartcase", Some(v)) => engine.options.smartcase = v != 0,
            ("showmatch", Some(v)) => engine.options.showmatch = v != 0,
            ("flash", Some(v)) => engine.options.flash = v != 0,
            ("tabstop", Some(v)) => engine.options.tabstop = v.max(1),
            ("shiftwidth", Some(v)) => engine.options.shiftwidth = v.max(1),
            ("autoindent", None) => engine.options.autoindent = !negated,
            ("expandtab", None) => engine.options.expandtab = !negated,
            ("ignorecase", None) => engine.options.ignorecase = !negated,
            ("smartcase", None) => engine.options.smartcase = !negated,
            ("showmatch", None) => engine.options.showmatch = !negated,
            ("flash", None) => engine.options.flash = !negated,
            ("tabstop", None) => {
                if negated {
                    return ExResult::err("invalid option: no".to_owned());
                }
            }
            ("shiftwidth", None) => {}
            _ => {}
        }
        let shown = match (key, value) {
            (_, Some(v)) => format!("{key}={v}"),
            ("autoindent", None) => fmt_bool(engine.options.autoindent, "autoindent"),
            ("expandtab", None) => fmt_bool(engine.options.expandtab, "expandtab"),
            ("ignorecase", None) => fmt_bool(engine.options.ignorecase, "ignorecase"),
            ("smartcase", None) => fmt_bool(engine.options.smartcase, "smartcase"),
            ("showmatch", None) => fmt_bool(engine.options.showmatch, "showmatch"),
            ("flash", None) => fmt_bool(engine.options.flash, "flash"),
            _ => key.to_owned(),
        };
        notes.push(shown);
    }
    let message = if notes.is_empty() { print_options(engine) } else { notes.join(" ") };
    ExResult { ok: true, message, quit: false }
}

fn fmt_bool(v: bool, name: &str) -> String {
    if v { name.to_owned() } else { format!("no{name}") }
}

pub fn print_options(engine: &Engine) -> String {
    let o = &engine.options;
    [
        fmt_bool(o.autoindent, "autoindent"),
        fmt_bool(o.expandtab, "expandtab"),
        fmt_bool(o.ignorecase, "ignorecase"),
        fmt_bool(o.showmatch, "showmatch"),
        fmt_bool(o.flash, "flash"),
        format!("tabstop={}", o.tabstop),
        format!("shiftwidth={}", o.shiftwidth),
    ]
    .join(" ")
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ExResult {
    pub ok: bool,
    pub message: String,
    pub quit: bool,
}

impl ExResult {
    pub fn ok(message: impl Into<String>) -> Self {
        Self { ok: true, message: message.into(), quit: false }
    }
    pub fn err(message: impl Into<String>) -> Self {
        Self { ok: false, message: message.into(), quit: false }
    }
}

pub fn run_ex(engine: &mut Engine, line: &str) -> ExResult {
    let ParsedEx { range, cmd, bang: _, args } = parse_ex(line);
    if cmd.is_empty() {
        if range.trim().is_empty() {
            return ExResult::ok("");
        }
        let (a, _) = match resolve_range(engine, &range) {
            Ok(v) => v,
            Err(e) => return ExResult::err(e),
        };
        let pos = b::first_non_blank(engine.text(), b::line_offset(engine.text(), a));
        engine.set_cursor_raw(pos);
        return ExResult::ok("");
    }
    match cmd.as_str() {
        "s" => ex_substitute(engine, &range, &args, false),
        "d" | "delete" => ex_delete(engine, &range, &args),
        "y" | "yank" => ex_yank(engine, &range, &args),
        "=" => match resolve_range(engine, &range) {
            Ok((a, _)) => ExResult::ok((a + 1).to_string()),
            Err(e) => ExResult::err(e),
        },
        "list" | "l" => match resolve_range(engine, &range) {
            Ok((a, z)) => {
                let mut out = Vec::new();
                for n in a..=z {
                    let s = b::line_offset(engine.text(), n);
                    out.push(b::line_text(engine.text(), s).replace('\t', "^I"));
                }
                ExResult::ok(format!("{}$", out.join("$\\n")))
            }
            Err(e) => ExResult::err(e),
        },
        "set" | "se" => apply_set(engine, &args),
        "version" | "ve" => ExResult::ok("jsbarevi-rs 0.1.0"),
        "features" => ExResult::ok("jsbarevi-rs: no ex mode, no macros, no block visual, regex, marks, registers, visual"),
        "file" | "f" => ExResult::ok("[No Name]"),
        "e" | "edit" => {
            if !args.is_empty() {
                ExResult::err("no file — this buffer is a page field")
            } else {
                ExResult::err("no editor transport configured for this host")
            }
        }
        "w" | "write" | "wq" | "x" => ExResult::err("no editor transport configured for this host"),
        "q" | "quit" => ExResult { ok: true, message: String::new(), quit: true },
        "read" | "r" | "n" | "next" | "prev" | "rewind" => ExResult::err(format!(":{cmd} has no meaning in a page field")),
        "!" => ExResult::err("no shell in a page"),
        other => ExResult::err(format!("unknown command: :{other}")),
    }
}

fn ex_substitute(engine: &mut Engine, range: &str, args: &str, _bang: bool) -> ExResult {
    let chars: Vec<char> = args.chars().collect();
    let Some(&delim) = chars.first() else { return ExResult::err("no pattern") };
    let mut parts: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut esc = false;
    for &c in chars.iter().skip(1) {
        if esc {
            cur.push('\\');
            cur.push(c);
            esc = false;
            continue;
        }
        if c == '\\' {
            esc = true;
            continue;
        }
        if c == delim {
            parts.push(std::mem::take(&mut cur));
            continue;
        }
        cur.push(c);
    }
    parts.push(cur);
    let pat_raw = parts.first().cloned().unwrap_or_default();
    let repl_raw = parts.get(1).cloned().unwrap_or_default();
    let flags = parts.get(2).cloned().unwrap_or_default();
    let pattern = if pat_raw.is_empty() { engine.last_search.clone() } else { Some(pat_raw) };
    let Some(pattern) = pattern else { return ExResult::err("no previous pattern") };
    engine.last_search = Some(pattern.clone());
    if flags.contains('c') {
        return ExResult::err("the c flag needs interaction and is not supported");
    }
    let (a, b_line) = match resolve_range(engine, range) {
        Ok(v) => v,
        Err(e) => return ExResult::err(e),
    };
    let re = match compile_pattern(&pattern, engine.options.ignorecase) {
        Ok(r) => r,
        Err(e) => return ExResult::err(e),
    };
    let global = flags.contains('g');
    let text_snapshot = engine.text().to_owned();
    let mut pieces = String::new();
    let mut last = 0usize;
    let mut changed = 0usize;
    for n in a..=b_line {
        let s = b::line_offset(&text_snapshot, n);
        let e = b::line_end(&text_snapshot, s);
        if s > last {
            pieces.push_str(&text_snapshot[last..s]);
            last = s;
        }
        let line_text = &text_snapshot[s..e];
        let mut out = String::new();
        let mut pos = 0usize;
        let mut hits = 0usize;
        for caps in re.captures_iter(line_text) {
            let Some(whole) = caps.get(0) else { continue };
            if whole.as_str().is_empty() {
                if whole.end() >= line_text.len() {
                    break;
                }
                continue;
            }
            out.push_str(&line_text[pos..whole.start()]);
            out.push_str(&expand_replacement(&repl_raw, &caps, whole.as_str()));
            pos = whole.end();
            hits += 1;
            if !global {
                break;
            }
        }
        if hits > 0 {
            out.push_str(&line_text[pos..]);
            pieces.push_str(&out);
            changed += 1;
        } else {
            pieces.push_str(line_text);
        }
        last = e;
        if e < text_snapshot.len() {
            pieces.push('\n');
            last = e + 1;
        }
    }
    pieces.push_str(&text_snapshot[last.min(text_snapshot.len())..]);
    if changed == 0 {
        return ExResult::err(format!("pattern not found: {pattern}"));
    }
    let cursor = engine.cursor().min(pieces.len());
    let before = engine.text().to_owned();
    engine.set_text_raw(&pieces, cursor);
    engine.note_line_change(a, b_line, &before);
    ExResult::ok("")
}

fn ex_delete(engine: &mut Engine, range: &str, args: &str) -> ExResult {
    let arg = args.trim();
    if let Some(bad) = engine.bad_register(arg) {
        return ExResult::err(bad);
    }
    let (a, z) = match resolve_range(engine, range) {
        Ok(v) => v,
        Err(e) => return ExResult::err(e),
    };
    let text = engine.text().to_owned();
    let mut from = b::line_offset(&text, a);
    let mut to = b::line_end(&text, b::line_offset(&text, z));
    if to < text.len() {
        to += 1;
    } else if from > 0 {
        from -= 1;
    }
    engine.delete_range(from, to, true, true, if arg.is_empty() { None } else { Some(arg) });
    let len = engine.text().len();
    let mut cursor = from.min(len.saturating_sub(1));
    let t = engine.text().to_owned();
    cursor = b::first_non_blank(&t, cursor);
    engine.set_cursor_raw(cursor);
    ExResult::ok("")
}

fn ex_yank(engine: &mut Engine, range: &str, args: &str) -> ExResult {
    let arg = args.trim();
    if let Some(bad) = engine.bad_register(arg) {
        return ExResult::err(bad);
    }
    let (a, z) = match resolve_range(engine, range) {
        Ok(v) => v,
        Err(e) => return ExResult::err(e),
    };
    let text = engine.text().to_owned();
    let from = b::line_offset(&text, a);
    let mut to = b::line_end(&text, b::line_offset(&text, z));
    if to < text.len() {
        to += 1;
    }
    engine.yank_range(from, to, true, if arg.is_empty() { None } else { Some(arg) });
    ExResult::ok(format!("{} lines yanked", z - a + 1))
}
