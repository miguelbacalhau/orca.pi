Run `bun run demo:execution`, then `/execution-demo`.

The deterministic demo uses a temporary Git repository, with no model calls.
A dependency graph builds once, publishes a verified candidate, and rejects
another candidate. It injects an exception immediately after the successful ref
update, then resumes the workflow from its first journal. The completed build
and rejection are reused; publication is reconciled from durable intent without
rerunning its check. The rejected target stays unchanged. Scratch files are
removed after both executions drain. The automated test runs the same scenario.

An exception models interrupted application code whose owned work can drain.
An actual process crash leaves ownership in place and requires manual recovery;
the integration tests also exercise that stricter path with SIGKILL.
