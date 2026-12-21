//! Port of jsbarevi's `src/engine/registers.js`.

use std::collections::HashMap;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RegisterEntry {
    pub text: String,
    pub linewise: bool,
}

pub fn is_named(name: &str) -> bool {
    name.len() == 1 && name.as_bytes()[0].is_ascii_alphabetic()
}

pub fn is_clipboard(name: Option<&str>) -> bool {
    matches!(name, Some("+") | Some("*"))
}

pub trait Clipboard {
    fn read(&self) -> Option<String>;
    fn write(&self, text: &str);
}

pub struct Registers {
    store: HashMap<String, RegisterEntry>,
    clipboard: Option<Box<dyn Clipboard>>,
}

impl Default for Registers {
    fn default() -> Self {
        Self { store: HashMap::new(), clipboard: None }
    }
}

impl Registers {
    pub fn with_clipboard(clipboard: Option<Box<dyn Clipboard>>) -> Self {
        Self { store: HashMap::new(), clipboard }
    }

    pub fn read(&self, name: Option<&str>) -> Option<RegisterEntry> {
        if name == Some("_") {
            return None;
        }
        if is_clipboard(name) {
            return self.read_clipboard();
        }
        self.store.get(name.unwrap_or("\"")).cloned()
    }

    pub fn write(&mut self, text: &str, linewise: bool, name: Option<&str>) -> Result<(), String> {
        let entry = RegisterEntry { text: text.to_owned(), linewise };
        if name == Some("_") {
            return Ok(());
        }
        if is_clipboard(name) {
            self.store.insert("\"".into(), entry);
            self.write_clipboard(text, linewise);
            return Ok(());
        }
        if let Some(name) = name
            && !is_named(name)
        {
            return Err(format!("unsupported register: {name}"));
        }
        let Some(name) = name else {
            self.store.insert("\"".into(), entry);
            return Ok(());
        };
        let stored = if name.as_bytes()[0].is_ascii_uppercase() {
            let lower = name.to_ascii_lowercase();
            self.append(&lower, entry)
        } else {
            entry
        };
        self.store.insert(name.to_ascii_lowercase(), stored.clone());
        self.store.insert("\"".into(), stored);
        Ok(())
    }

    fn append(&self, key: &str, entry: RegisterEntry) -> RegisterEntry {
        let Some(prev) = self.store.get(key) else {
            return entry;
        };
        if prev.linewise || entry.linewise {
            let a = prev.text.strip_suffix('\n').unwrap_or(&prev.text);
            let b = entry.text.strip_suffix('\n').unwrap_or(&entry.text);
            RegisterEntry { text: format!("{a}\n{b}"), linewise: true }
        } else {
            RegisterEntry { text: format!("{}{}", prev.text, entry.text), linewise: false }
        }
    }

    fn read_clipboard(&self) -> Option<RegisterEntry> {
        let clip = self.clipboard.as_ref()?;
        let value = clip.read()?;
        let linewise = value.ends_with('\n');
        Some(RegisterEntry {
            text: if linewise { value.strip_suffix('\n').unwrap_or(&value).to_owned() } else { value },
            linewise,
        })
    }

    fn write_clipboard(&self, text: &str, linewise: bool) {
        let Some(clip) = self.clipboard.as_ref() else { return };
        if linewise {
            let payload = format!("{}\n", text.strip_suffix('\n').unwrap_or(text));
            clip.write(&payload);
        } else {
            clip.write(text);
        }
    }
}
