#![no_std]
#![forbid(unsafe_code)]
#![deny(missing_docs)]

//! Platform-independent, deterministic membership verification and evaluation.
//!
//! This crate deliberately excludes PAKE sessions, operating-system entropy,
//! clocks, persistence, networking and platform private-key storage. It is the
//! single Rust authorization engine shared by native and WebAssembly adapters.

extern crate alloc;

#[cfg(test)]
extern crate std;

mod membership;
pub use membership::*;

mod membership_ledger;
pub use membership_ledger::*;

mod membership_state;
pub use membership_state::*;
