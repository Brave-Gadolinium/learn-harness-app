# SDD ledger — plan: ChatGPT Space page_2fb3cbf534bc8191a69cb5c8f0dd12d4

Ruling: execute inline on a feature branch — the user explicitly approved implementation; preserve the pre-existing dirty worktree.

Pre-flight: the existing chat API, SQLite chat store, Ollama client and agent security layer are shared interfaces for the new orchestration API and UI.

Ruling: keep model execution sequential because the target machine has RTX 2060 12 GB VRAM and 16 GB RAM.

Ruling: the analyst asks for critical clarification before architecture; safe defaults are not silently invented for blocking requirements.

Ruling: developer, tester and reviewer stages must use their assigned tools; text-only claims are rejected when the stage requires filesystem or terminal evidence.

Ruling: prefer installed `qwen3:8b` for structured tool calls, with `qwen2.5-coder:7b` as the local fallback when available.

Ruling: relative agent paths resolve from the configured workspace root, never from the application cwd.

Ruling: repeated tool calls trigger text-only recovery and every orchestration run has a protective tool-call ceiling; stopping a stream persists the current stage as waiting.

Implementation status: orchestration API, role pipeline, journal storage, tool permissions, UI stage board, streaming status, stop/continue state, security boundaries and tests are implemented. Fresh unit/type/lint checks pass; end-to-end model completion remains model-dependent and must be reported from the actual run journal.

Verification: a real local run completed all six stages with `qwen3:8b`, emitted 114 journal events, created project files and ended with a reviewer/release `FIX_REQUIRED` verdict rather than falsely claiming production readiness. Local and LAN HTTP checks returned 200; measured snapshot during inference was 7.3/12 GB VRAM and 12.3/15.9 GB RAM.
