from conftest import make_wav


class Crash(BaseException):
    """Simulates the PC turning off mid-job (not caught like a normal error)."""


def test_job_resumes_after_restart(env):
    h, _ = env.upload(make_wav())
    calls = []
    w = env.worker()
    steps = dict(w.steps)

    def counted(name):
        def run(ctx):
            calls.append(name)
            return steps[name](ctx)
        return run

    w.steps = {k: counted(k) for k in steps}

    def crash(ctx):
        raise Crash()

    w.steps["structure"] = crash
    try:
        w.run_one()
    except Crash:
        pass
    job = env.queue.get(h)
    assert job["status"] == "running"
    assert '"separate"' in job["steps_done"]
    # Restart: a fresh worker recovers the job and skips finished steps.
    calls.clear()
    w2 = env.worker()
    w2.steps = {k: counted(k) for k in steps}
    assert env.queue.recover() == 1
    assert w2.run_one() is True
    assert env.queue.get(h)["status"] == "done"
    assert "identify" not in calls and "separate" not in calls
    assert calls[:2] == ["structure", "features"]


def test_failures_retry_then_stop(env):
    h, _ = env.upload(make_wav())
    w = env.worker()

    def boom(ctx):
        raise RuntimeError("model crashed")

    w.steps["separate"] = boom
    for attempt in range(3):
        env.db.connect().execute("UPDATE jobs SET not_before_ms=0")
        w.run_one()
    job = env.queue.get(h)
    assert job["status"] == "failed" and job["attempts"] == 3
    assert "model crashed" in job["error"]
    assert env.queue.retry_failed() == 1


def test_optional_steps_do_not_block_the_song(env):
    h, _ = env.upload(make_wav())
    env.worker().run_one()  # fake embed/tags raise: recorded as skipped
    assert env.queue.get(h)["status"] == "done"
    sid = env.queue.get(h)["song_id"]
    models = {r["step"]: r["model"] for r in env.db.outputs(sid)}
    assert models["embed"] == "skipped" and models["phone"] == "fake-phone"
