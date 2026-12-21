//! Port of jsbarevi's `src/engine/buffer.js`.
//!
//! Offsets are UTF-8 byte offsets. Character stepping always goes through
//! [`next_char`] / [`prev_char`], so a multibyte character is never split.
//!
//! The engine's buffer ALWAYS ends with exactly one `\n`; the host text is the
//! buffer without that terminator.

pub fn ensure_eol(text: &str) -> String {
    if text.ends_with('\n') {
        text.to_owned()
    } else {
        format!("{text}\n")
    }
}

pub fn host_text(text: &str) -> String {
    if text == "\n" {
        String::new()
    } else {
        text.strip_suffix('\n').unwrap_or(text).to_owned()
    }
}

/// A field value is line-separated: a value ending in a newline needs one more
/// before it means the same thing in the line-terminated buffer model.
pub fn from_field(value: &str) -> String {
    if value.ends_with('\n') {
        format!("{value}\n")
    } else {
        value.to_owned()
    }
}

pub fn next_char(text: &str, i: usize) -> usize {
    if i >= text.len() {
        return i;
    }
    let len = text[i..].chars().next().map_or(1, char::len_utf8);
    i + len
}

pub fn prev_char(text: &str, i: usize) -> usize {
    if i == 0 {
        return 0;
    }
    let i = i.min(text.len());
    let len = text[..i].chars().next_back().map_or(1, char::len_utf8);
    i - len
}

pub fn char_at(text: &str, i: usize) -> Option<char> {
    if i >= text.len() || !text.is_char_boundary(i) {
        return None;
    }
    text[i..].chars().next()
}

pub fn is_word_char(c: Option<char>) -> bool {
    c.is_some_and(|c| c.is_ascii_alphanumeric() || c == '_')
}

pub fn is_blank(c: Option<char>) -> bool {
    matches!(c, Some(' ') | Some('\t'))
}

pub fn line_start(text: &str, i: usize) -> usize {
    let i = i.min(text.len());
    text[..i].rfind('\n').map_or(0, |nl| nl + 1)
}

pub fn line_end(text: &str, i: usize) -> usize {
    let i = i.min(text.len());
    text[i..].find('\n').map_or(text.len(), |nl| i + nl)
}

pub fn line_text(text: &str, i: usize) -> String {
    text[line_start(text, i)..line_end(text, i)].to_owned()
}

pub fn line_number(text: &str, i: usize) -> usize {
    text[..i.min(text.len())].bytes().filter(|b| *b == b'\n').count()
}

pub fn line_count(text: &str) -> usize {
    if text.is_empty() {
        return 1;
    }
    let n = 1 + text.bytes().filter(|b| *b == b'\n').count();
    if text.ends_with('\n') { n.saturating_sub(1).max(1) } else { n }
}

pub fn line_offset(text: &str, n: usize) -> usize {
    if n == 0 {
        return 0;
    }
    let max = line_count(text).saturating_sub(1);
    let n = n.min(max);
    let mut seen = 0;
    for (k, b) in text.bytes().enumerate() {
        if b == b'\n' {
            seen += 1;
            if seen == n {
                return k + 1;
            }
        }
    }
    line_start(text, text.len())
}

pub fn first_non_blank(text: &str, i: usize) -> usize {
    let s = line_start(text, i);
    let e = line_end(text, i);
    let mut k = s;
    while k < e && is_blank(char_at(text, k)) {
        k = next_char(text, k);
    }
    if k >= e { s } else { k }
}

pub fn last_char_offset(text: &str, i: usize) -> usize {
    let s = line_start(text, i);
    let e = line_end(text, i);
    if e == s { s } else { prev_char(text, e) }
}

pub fn is_line_empty(text: &str, i: usize) -> bool {
    line_start(text, i) == line_end(text, i)
}

pub fn clamp_to_line_end(text: &str, reference: usize, offset: usize) -> usize {
    let s = line_start(text, reference);
    let last = last_char_offset(text, reference);
    if offset < s {
        s
    } else if offset > last {
        last
    } else {
        offset
    }
}

fn classify(c: Option<char>, big: bool) -> u8 {
    match c {
        None | Some('\n') => 0,
        Some(' ') | Some('\t') => 0,
        Some(_) if big => 1,
        Some(c) if is_word_char(Some(c)) => 1,
        Some(_) => 2,
    }
}

pub fn word_forward(text: &str, i: usize, big: bool) -> usize {
    let kind = classify(char_at(text, i), big);
    let mut k = i;
    while k < text.len() && classify(char_at(text, k), big) == kind && kind != 0 {
        let Some(c) = char_at(text, k) else { break };
        if c == '\n' {
            break;
        }
        k = next_char(text, k);
    }
    while k < text.len() && classify(char_at(text, k), big) == 0 {
        if char_at(text, k) == Some('\n') && is_line_empty(text, k + 1) {
            return k + 1;
        }
        k = next_char(text, k);
    }
    k
}

pub fn word_back(text: &str, i: usize, big: bool) -> usize {
    word_back_floor(text, i, big, 0)
}

pub fn word_back_floor(text: &str, i: usize, big: bool, lo: usize) -> usize {
    let mut k = prev_char(text, i);
    while k > lo && classify(char_at(text, k), big) == 0 {
        if k == line_start(text, k) && is_line_empty(text, k) {
            return k;
        }
        k = prev_char(text, k);
    }
    let kind = classify(char_at(text, k), big);
    while k > lo {
        let p = prev_char(text, k);
        if classify(char_at(text, p), big) != kind {
            break;
        }
        k = p;
    }
    k
}

pub fn word_end(text: &str, i: usize, big: bool) -> usize {
    let kind0 = classify(char_at(text, i), big);
    if kind0 != 0 {
        let mut k = next_char(text, i);
        if k < text.len() && classify(char_at(text, k), big) == kind0 {
            while k < text.len() && classify(char_at(text, k), big) == kind0 {
                k = next_char(text, k);
            }
            return prev_char(text, k);
        }
    }
    let mut k = if kind0 == 0 { i } else { next_char(text, i) };
    while k < text.len() && classify(char_at(text, k), big) == 0 {
        k = next_char(text, k);
    }
    if k >= text.len() {
        return if text.is_empty() { 0 } else { last_char_offset(text, text.len().saturating_sub(1)) };
    }
    let kind = classify(char_at(text, k), big);
    while k < text.len() && classify(char_at(text, k), big) == kind {
        k = next_char(text, k);
    }
    prev_char(text, k)
}

pub fn paragraph_forward(text: &str, i: usize, count: usize) -> usize {
    let mut k = i;
    let last = line_count(text).saturating_sub(1);
    for _ in 0..count {
        k = line_end(text, k);
        if k < text.len() {
            k += 1;
        }
        while k < text.len() && !is_line_empty(text, k) {
            let ln = line_number(text, k);
            if ln >= last {
                k = text.len();
                break;
            }
            k = line_offset(text, ln + 1);
        }
    }
    k
}

pub fn paragraph_back(text: &str, i: usize, count: usize) -> usize {
    let mut k = i;
    for _ in 0..count {
        let ln = line_number(text, k);
        let mut target = ln;
        while target > 0 && !is_line_empty(text, line_offset(text, target - 1)) {
            target -= 1;
        }
        if target > 0 {
            target -= 1;
        }
        k = line_offset(text, target);
    }
    k
}

fn sentence_end(c: Option<char>) -> bool {
    matches!(c, Some('.' | '!' | '?'))
}

fn sentence_space(c: Option<char>) -> bool {
    c.is_some_and(|c| c.is_whitespace())
}

pub fn sentence_forward(text: &str, i: usize, count: usize) -> usize {
    let mut k = i;
    for _ in 0..count {
        let mut e = line_end(text, k);
        let mut found = None;
        let mut p = k;
        while p < e {
            if sentence_end(char_at(text, p)) {
                let mut q = next_char(text, p);
                while q < e && matches!(char_at(text, q), Some(')' | ']' | '"' | '\'' | '”' | '’')) {
                    q = next_char(text, q);
                }
                if q >= e || is_blank(char_at(text, q)) {
                    found = Some(q);
                    break;
                }
            }
            p = next_char(text, p);
        }
        let Some(mut found) = found else {
            if e >= text.len() {
                return last_char_offset(text, e);
            }
            e += 1;
            k = if e < text.len() { first_non_blank(text, e) } else { e };
            continue;
        };
        while found < text.len()
            && (sentence_space(char_at(text, found))
                || matches!(char_at(text, found), Some(')' | ']' | '"' | '\'' | '”' | '’')))
        {
            found = next_char(text, found);
        }
        k = if found >= text.len() { last_char_offset(text, text.len()) } else { found };
    }
    k
}

pub fn sentence_back(text: &str, i: usize, count: usize) -> usize {
    let mut k = i;
    for _ in 0..count {
        let mut p = prev_char(text, k);
        let mut hit = None;
        while p > 0 {
            if sentence_end(char_at(text, p)) {
                let q = next_char(text, p);
                if q >= text.len() || sentence_space(char_at(text, q)) {
                    hit = Some(q);
                    break;
                }
            }
            p = prev_char(text, p);
        }
        let Some(mut hit) = hit else { return 0 };
        while hit < text.len() && sentence_space(char_at(text, hit)) {
            hit = next_char(text, hit);
        }
        k = hit;
    }
    k
}

pub fn match_bracket(text: &str, i: usize) -> Option<usize> {
    let c = char_at(text, i)?;
    let close = match c {
        '(' => ')',
        '[' => ']',
        '{' => '}',
        '<' => '>',
        _ => '\0',
    };
    if close != '\0' {
        let mut depth = 0;
        let mut k = i;
        while k < text.len() {
            if let Some(ch) = char_at(text, k) {
                if ch == c {
                    depth += 1;
                } else if ch == close {
                    depth -= 1;
                    if depth == 0 {
                        return Some(k);
                    }
                }
            }
            k = next_char(text, k);
        }
        return None;
    }
    let open = match c {
        ')' => '(',
        ']' => '[',
        '}' => '{',
        '>' => '<',
        _ => return None,
    };
    let mut depth = 0;
    let mut k = i;
    loop {
        if let Some(ch) = char_at(text, k) {
            if ch == c {
                depth += 1;
            } else if ch == open {
                depth -= 1;
                if depth == 0 {
                    return Some(k);
                }
            }
        }
        if k == 0 {
            break;
        }
        k = prev_char(text, k);
    }
    None
}
