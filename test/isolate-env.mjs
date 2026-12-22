// Keep a developer's own PI_CODING_AGENT_DIR from leaking into tests and hiding missing per-test isolation.
delete process.env.PI_CODING_AGENT_DIR;
