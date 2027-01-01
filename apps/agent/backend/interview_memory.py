"""Resolve exact, reviewed sources for an opt-in, same-session question preview."""
from ai.codec import decode, encode
from ai import ModelError
from learning_agent.compaction import Compaction, Source, covered_all, digest
from learning_agent.interview_context import next_question
from .interview_store import entry, turns


def definitions(learning, session, tools):
    workspace = session.grant.workspace
    if workspace:
        tools += learning.workspace_tools(workspace.id)
    return tuple(t.definition for t in tools)


def question(store, session, row, state, direction):
    history = [store.question_history(session, record) for record in state["turns"]]
    return next_question(entry(session, row["topic_seq"]), direction, turns(session, state), history,
                         lambda refs: list(store.groups(session, refs).values()))


def reviewed(db, session, target):
    # Never cross the session boundary. Only completed reports for the exact
    # frozen answers are eligible, even if another interview finished later.
    rows = db.execute("""SELECT i.id,i.number,i.state,r.data,r.frozen_revision,r.version,r.id report_id,
            c.fingerprint cached,c.data summary FROM interviews i
        JOIN interview_reports r ON i.id=r.interview_id
        LEFT JOIN interview_summaries c ON c.interview_id=i.id AND c.report_id=r.id
        WHERE i.session_id=? AND i.id!=? AND r.complete=1 AND r.version=(
            SELECT max(version) FROM interview_reports WHERE interview_id=i.id AND complete=1)
        ORDER BY i.number DESC LIMIT 24""", (session.head.id, target))
    for row in rows:
        state, report = decode(row["state"]), decode(row["data"])
        records = [(f"t{n}", t) for n, t in enumerate(state["turns"], 1) if t.get("answer")]
        answered = [key for key, _ in records]
        if (state["phase"] != "reported" or state.get("frozen") != row["frozen_revision"]
                or report["reportId"] != row["report_id"] or report["version"] != row["version"]
                or not covered_all(report, answered)):
            continue
        refs = []
        labels = []
        for (key, turn), item in zip(records, report["items"]):
            question = decode(entry(session, turn["question"]).message.content)
            evidence = list(dict.fromkeys(question["evidenceIds"] + item["evidenceIds"]))
            refs.append([key, turn["question"], turn["answer"], evidence])
            labels.append(question["focus"].strip())
        focus = tuple(dict.fromkeys(labels))
        fingerprint = digest([1, session.head.id, session.head.workspace, session.head.service,
                              row["id"], state["frozen"], row["report_id"], row["version"], refs, focus])
        if fingerprint == row["cached"]:
            try:
                cached = decode(row["summary"])
            except ModelError:
                cached = {}
            selected = cached.get("focus")
            if (cached.get("references") == refs and isinstance(selected, list) and selected
                    and len(selected) <= len(focus) and all(label in focus for label in selected)):
                focus = tuple(selected)
        if focus:
            yield Source(row["id"], row["number"], row["report_id"], row["version"], fingerprint, tuple(refs), focus)


def prepare(learning, store, session, row, state, queue, grant_id):
    sources = list(reviewed(store.db, session, row["id"]))
    estimate = 0
    if sources:
        pending = queue.state.pending
        direction = queue.state.active if pending is None else pending
        prompt = question(store, session, row, state, direction)
        tools = definitions(learning, session, store.card_tools(row))
        estimate = prompt.estimate(tools)
        minimum = prompt.estimate(tools, required_only=True)
    scope = [session.head.id, row["id"], session.head.revision, grant_id]
    return Compaction(sources, scope, estimate, minimum if sources else 0)


def save_summaries(db, plan, labels):
    # Runs in the question's CAS transaction. Never persist failed/late runs,
    # generated prose or a combination of references from different interviews.
    chosen = set(labels)
    for source in plan.sources:
        focus = [f for f in source.focus if f in chosen]
        if not focus:
            continue
        db.execute("""INSERT INTO interview_summaries VALUES (?,?,?,?)
            ON CONFLICT(interview_id) DO UPDATE SET report_id=excluded.report_id,
            fingerprint=excluded.fingerprint,data=excluded.data
            WHERE fingerprint!=excluded.fingerprint OR data!=excluded.data""",
            (source.interview, source.report, source.fingerprint,
             encode(dict(references=source.references, focus=focus))))
