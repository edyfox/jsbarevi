//! Shared conformance fixtures: runs `conformance/*.json` through the canonical
//! engine using the same host simulation the JS/wasm harness uses.

use std::fs;
use std::path::PathBuf;

use serde_json::Value;
use vim_core::buffer as b;
use vim_core::{Engine, Mode};

fn tokenize(seq: &str) -> Vec<String> {
    let mut out = Vec::new();
    let chars: Vec<char> = seq.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '<' {
            let mut j = i + 1;
            while j < chars.len() && chars[j] != '>' {
                j += 1;
            }
            if j < chars.len() {
                let inner: String = chars[i + 1..j].iter().collect();
                if !inner.is_empty() && inner.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
                    out.push(format!("<{inner}>"));
                    i = j + 1;
                    continue;
                }
            }
        }
        out.push(chars[i].to_string());
        i += 1;
    }
    out
}

fn map_token(tok: &str) -> String {
    match tok {
        "<Esc>" => "Esc".into(),
        "<CR>" => "CR".into(),
        "<Tab>" => "Tab".into(),
        "<BS>" => "BS".into(),
        "<C-r>" => "C-r".into(),
        "<C-w>" => "C-w".into(),
        "<C-u>" => "C-u".into(),
        "<C-d>" => "C-d".into(),
        "<C-f>" => "C-f".into(),
        "<C-b>" => "C-b".into(),
        "<C-e>" => "C-e".into(),
        "<C-y>" => "C-y".into(),
        "<C-g>" => "C-g".into(),
        "<C-a>" => "C-a".into(),
        "<C-x>" => "C-x".into(),
        "<Space>" => " ".into(),
        "<Left>" => "CaretLeft".into(),
        "<Right>" => "CaretRight".into(),
        other => other.into(),
    }
}

fn floor_boundary(s: &str, mut i: usize) -> usize {
    i = i.min(s.len());
    while i > 0 && !s.is_char_boundary(i) {
        i -= 1;
    }
    i
}

fn prev_boundary(s: &str, i: usize) -> usize {
    let j = floor_boundary(s, i);
    if j == 0 {
        return 0;
    }
    s[..j].chars().next_back().map_or(0, |c| j - c.len_utf8())
}

fn host_edit(engine: &mut Engine, next_text: &str, next_cursor: usize) {
    engine.apply_host_edit(&b::from_field(next_text), next_cursor);
}

fn host_type(engine: &mut Engine, key: &str) {
    let t = engine.host_text();
    let c = floor_boundary(&t, engine.cursor().min(t.len()));
    if key == "BS" {
        if c > 0 {
            let p = prev_boundary(&t, c);
            let next = format!("{}{}", &t[..p], &t[c..]);
            host_edit(engine, &next, p);
        }
        return;
    }
    if key == "CR" {
        let next = format!("{}\n{}", &t[..c], &t[c..]);
        host_edit(engine, &next, c + 1);
        return;
    }
    if key == "Tab" {
        let next = format!("{}\t{}", &t[..c], &t[c..]);
        host_edit(engine, &next, c + 1);
        return;
    }
    let next = format!("{}{}{}", &t[..c], key, &t[c..]);
    host_edit(engine, &next, c + key.len());
}

fn host_insert(engine: &mut Engine, text: &str) {
    let t = engine.host_text();
    let c = floor_boundary(&t, engine.cursor().min(t.len()));
    let next = format!("{}{}{}", &t[..c], text, &t[c..]);
    host_edit(engine, &next, c + text.len());
}

fn drive(engine: &mut Engine, keys: &str) {
    for tok in tokenize(keys) {
        let key = map_token(&tok);
        if key == "CaretLeft" || key == "CaretRight" {
            let dir: i32 = if key == "CaretLeft" { -1 } else { 1 };
            if engine.mode() == Mode::Insert {
                let host = engine.host_text();
                let cur = engine.cursor();
                let target = if dir < 0 {
                    prev_boundary(&host, cur)
                } else {
                    b::next_char(&host, cur).min(host.len())
                };
                engine.host_caret_moved(&host, target);
            } else {
                engine.feed(&key);
            }
            continue;
        }
        let r = engine.feed(&key);
        if let Some(text) = r.insert_text.clone() {
            host_insert(engine, &text);
            continue;
        }
        if !r.handled && engine.mode() == Mode::Insert {
            host_type(engine, &key);
        }
    }
}

fn normalise(t: &str) -> &str {
    t.strip_suffix('\n').unwrap_or(t)
}

fn position(engine: &Engine) -> (usize, usize) {
    let t = engine.text();
    let before = &t[..engine.cursor()];
    let line = before.matches('\n').count() + 1;
    let col_text = before.rsplit('\n').next().unwrap_or("");
    let col = col_text.encode_utf16().count() + 1;
    (line, col)
}

fn run_fixture(path: &PathBuf) -> (usize, usize) {
    let raw = fs::read_to_string(path).expect("fixture readable");
    let spec: Value = serde_json::from_str(&raw).expect("fixture json");
    let cases = spec["cases"].as_array().expect("cases array");
    let mut pass = 0;
    let mut fail = 0;
    for c in cases {
        let name = c["name"].as_str().unwrap_or("<unnamed>");
        let input = c["input"].as_str().unwrap_or("");
        let keys = c["keys"].as_str().unwrap_or("");
        let mut engine = Engine::new();
        engine.set_text(input, 0);
        drive(&mut engine, keys);
        let expect = &c["expect"];
        let mut bad = Vec::new();
        if let Some(want) = expect["text"].as_str() {
            if normalise(engine.text()) != normalise(want) {
                bad.push(format!("text {:?} != {:?}", normalise(engine.text()), normalise(want)));
            }
            if expect["line"].as_u64().is_some() || expect["col"].as_u64().is_some() {
                let (line, col) = position(&engine);
                if let Some(l) = expect["line"].as_u64() {
                    if line as u64 != l {
                        bad.push(format!("line {line} != {l}"));
                    }
                }
                if let Some(cc) = expect["col"].as_u64() {
                    if col as u64 != cc {
                        bad.push(format!("col {col} != {cc}"));
                    }
                }
            }
        }
        if bad.is_empty() {
            pass += 1;
        } else {
            fail += 1;
            println!("FAIL {name}: {}", bad.join("; "));
        }
    }
    (pass, fail)
}

#[test]
fn conformance_fixtures() {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("conformance");
    let mut files: Vec<PathBuf> = fs::read_dir(&dir)
        .expect("conformance dir")
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.extension().is_some_and(|x| x == "json"))
        .collect();
    files.sort();
    let mut pass = 0;
    let mut fail = 0;
    for file in files {
        let (p, f) = run_fixture(&file);
        pass += p;
        fail += f;
    }
    println!("conformance: {pass} passed, {fail} failed");
    assert!(fail == 0, "conformance fixtures failed");
    assert!(pass > 0, "no conformance fixtures found");
}
