//! Pure Rust editor engine shared by jsbarevi (browser extension / payloads via
//! wasm-bindgen) and OpenCode's composer Vim layer.
//!
//! The engine owns a line-terminated buffer and a cursor (UTF-8 byte offsets,
//! stepped on char boundaries). Hosts supply capabilities (metrics, viewport,
//! hscroll, scroll, clipboard, status, and an optional ex-command hook) as
//! synchronous closures.

pub mod buffer;
pub mod engine;
pub mod ex;
pub mod registers;

pub use buffer as b;
pub use engine::{
    Engine, FeedResult, HostExFn, Hscroll, Mode, Options, Point, PromptInfo, StatusFn, SubmitResult, Viewport,
};
pub use registers::{Clipboard, RegisterEntry, Registers};
