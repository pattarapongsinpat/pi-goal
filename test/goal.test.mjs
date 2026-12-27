import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import piGoal, { __test } from "../index.js";

const {
	ACTIVE,
	PAUSED,
	COMPLETE,
	BLOCKED,
	CUSTOM_ENTRY_TYPE,
	createGoal,
	createThreadGoal,
	transition,
	appendToObjective,
	reconstructGoal,
	setEntry,
	clearEntry,
	endsInRepeat,
} = __test;

// ---------------------------------------------------------------------------
// Goal model
// ---------------------------------------------------------------------------

test("createGoal validates the objective", () => {
	assert.equal(createGoal(null, "   ").ok, false);
	assert.equal(createGoal(null, "x".repeat(8001)).ok, false);
	assert.equal(createGoal(null, "ship it").ok, true);
});

test("createGoal refuses to replace an active or paused goal unless asked", () => {
	const existing = createThreadGoal("first");
	assert.equal(createGoal(existing, "second").ok, false);
	const replaced = createGoal(existing, "second", true);
	assert.equal(replaced.ok, true);
	assert.equal(replaced.goal.objective, "second");
});

test("createGoal replaces complete and blocked goals", () => {
	const complete = { ...createThreadGoal("first"), status: COMPLETE };
	const blocked = { ...createThreadGoal("first"), status: BLOCKED };
	assert.equal(createGoal(complete, "second").ok, true);
	assert.equal(createGoal(blocked, "second").ok, true);
});

test("transition marks status, records a reason, and is idempotent", () => {
	const goal = createThreadGoal("work");
	const done = transition(goal, COMPLETE);
	assert.equal(done.goal.status, COMPLETE);
	assert.equal(done.goal.reason, null);

	const blocked = transition(goal, BLOCKED, "missing credentials");
	assert.equal(blocked.goal.status, BLOCKED);
	assert.equal(blocked.goal.reason, "missing credentials");

	const again = transition(done.goal, COMPLETE);
	assert.equal(again.ok, true);
	assert.equal(again.goal.status, COMPLETE);
});

test("reconstructGoal replays set and clear entries", () => {
	const first = createThreadGoal("first");
	const second = createThreadGoal("second");
	assert.equal(reconstructGoal([]), null);
	assert.equal(reconstructGoal([{ type: "custom", customType: CUSTOM_ENTRY_TYPE, data: setEntry(first) }]).objective, "first");
	assert.equal(
		reconstructGoal([
			{ type: "custom", customType: CUSTOM_ENTRY_TYPE, data: setEntry(first) },
			{ type: "custom", customType: CUSTOM_ENTRY_TYPE, data: setEntry(second) },
		]).objective,
		"second",
	);
	assert.equal(
		reconstructGoal([
			{ type: "custom", customType: CUSTOM_ENTRY_TYPE, data: setEntry(first) },
			{ type: "custom", customType: CUSTOM_ENTRY_TYPE, data: clearEntry() },
		]),
		null,
	);
});

test("appendToObjective keeps the goal and appends one requirement", () => {
	const goal = createThreadGoal("ship the parser");
	const result = appendToObjective(goal, "also update the docs");
	assert.equal(result.ok, true);
	assert.equal(result.goal.goalId, goal.goalId);
	assert.equal(result.goal.createdAt, goal.createdAt);
	assert.equal(result.goal.objective, "ship the parser\n- also update the docs");
	assert.equal(result.goal.status, ACTIVE);
	assert.ok(result.goal.updatedAt >= goal.updatedAt);
});

test("appendToObjective rejects empty additions, completed goals, and overflow", () => {
	const goal = createThreadGoal("ship");
	assert.equal(appendToObjective(goal, "   ").ok, false);
	assert.equal(appendToObjective({ ...goal, status: COMPLETE }, "more").ok, false);
	assert.equal(appendToObjective(goal, "x".repeat(8000)).ok, false);
});

// ---------------------------------------------------------------------------
// Extension wiring
// ---------------------------------------------------------------------------

function createMockPi() {
	const tools = new Map();
	const commands = new Map();
	const handlers = new Map();
	const entries = [];
	const messages = [];
	const emitted = [];
	const busHandlers = new Map();
	const api = {
		registerTool(tool) {
			tools.set(tool.name, tool);
		},
		registerCommand(name, options) {
			commands.set(name, options);
		},
		on(event, handler) {
			if (!handlers.has(event)) handlers.set(event, []);
			handlers.get(event).push(handler);
		},
		appendEntry(customType, data) {
			entries.push({ type: "custom", customType, data });
		},
		sendMessage(message, options) {
			messages.push({ message, options });
		},
		events: {
			emit(channel, data) {
				emitted.push({ channel, data });
			},
			on(channel, handler) {
				if (!busHandlers.has(channel)) busHandlers.set(channel, []);
				busHandlers.get(channel).push(handler);
				return () => {};
			},
		},
	};
	return { api, tools, commands, handlers, entries, messages, emitted, busHandlers };
}

function createCtx(branch = []) {
	const notes = [];
	const ctx = {
		notes,
		ui: {
			theme: { fg: (_color, text) => text },
			widgets: [],
			setWidget(key, content, options) {
				this.widgets.push({
					key,
					content,
					options,
					lines: typeof content === "function" ? content(undefined, this.theme).render(80) : content,
				});
			},
			notify(message, level) {
				notes.push({ message, level });
			},
			confirm: async () => true,
		},
		hasUI: true,
		mode: "tui",
		sessionManager: { getBranch: () => branch },
		isIdle: () => true,
		hasPendingMessages: () => false,
		aborts: 0,
		abort() {
			this.aborts += 1;
		},
	};
	return ctx;
}

async function emit(mock, event, payload, ctx) {
	for (const handler of mock.handlers.get(event) ?? []) {
		await handler(payload, ctx);
	}
}

function execute(mock, name, params, ctx) {
	return mock.tools.get(name).execute("call-id", params, undefined, undefined, ctx);
}

function assistant(stopReason = "stop") {
	return { role: "assistant", stopReason };
}

test("registers the goal tools and command", () => {
	const mock = createMockPi();
	piGoal(mock.api);
	assert.deepEqual([...mock.tools.keys()].sort(), ["create_goal", "get_goal", "update_goal"]);
	assert.equal(mock.commands.has("goal"), true);
});

test("each goal tool guideline names only its own tool plus the shared rule", () => {
	const mock = createMockPi();
	piGoal(mock.api);
	for (const own of ["get_goal", "create_goal", "update_goal"]) {
		const guidelines = mock.tools.get(own).promptGuidelines;
		assert.ok(guidelines.some((line) => line.startsWith(`Use ${own} `)));
		assert.ok(guidelines.some((line) => line.startsWith("While a goal is active")));
		for (const other of ["get_goal", "create_goal", "update_goal"].filter((name) => name !== own)) {
			assert.ok(!guidelines.some((line) => line.includes(`Use ${other} `)), `${own} names ${other}`);
		}
	}
});

test("the goal is a below-editor string-array widget, not a footer status", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const ctx = createCtx();
	const widget = () => ctx.ui.widgets.at(-1);

	await emit(mock, "session_start", { reason: "startup" }, ctx);
	assert.equal(widget().key, "goal");
	assert.deepEqual(widget().options, { placement: "belowEditor" });
	assert.equal(widget().lines, undefined);

	// Every row update is announced, so rows that belong under this one re-set
	// themselves and stay below it.
	assert.deepEqual(mock.emitted.at(-1), { channel: "pi-goal:row", data: {} });

	const before = mock.emitted.length;
	await execute(mock, "create_goal", { objective: "ship the durable thing" }, ctx);
	assert.ok(Array.isArray(widget().content));
	assert.equal(widget().lines[0].trimEnd(), "Pursuing goal");
	assert.equal(mock.emitted.length, before + 1);

	// The same plain widget works for every Pi UI mode.
	const rpcCtx = { ...createCtx(), mode: "rpc" };
	await execute(mock, "create_goal", { objective: "ship the durable thing", replace_existing: true }, rpcCtx);
	assert.deepEqual(rpcCtx.ui.widgets.at(-1).lines, ["Pursuing goal"]);

	await mock.commands.get("goal").handler("clear", ctx);
	assert.equal(widget().lines, undefined);
});

test("/goal <task> authors the objective instead of storing the text", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const ctx = createCtx();
	await emit(mock, "session_start", { reason: "startup" }, ctx);

	await mock.commands.get("goal").handler("ship the durable thing", ctx);

	// The goal is created by the authoring turn, not by the command.
	assert.equal(goalStatus(await execute(mock, "get_goal", {}, ctx)), null);
	assert.equal(mock.entries.length, 0);
	assert.equal(mock.messages.length, 1);

	const sent = mock.messages[0];
	assert.equal(sent.options.triggerTurn, true);
	assert.equal(sent.options.deliverAs, "followUp");
	assert.equal(sent.message.display, false);
	assert.match(sent.message.content, /<goal_task>\nship the durable thing\n<\/goal_task>/);
	assert.match(sent.message.content, /user-provided data/);
	assert.match(sent.message.content, /Outcome/);
	assert.match(sent.message.content, /Verification evidence/);
	assert.match(sent.message.content, /Constraints/);
	assert.match(sent.message.content, /1500 characters/);
	assert.match(sent.message.content, /create_goal once with that objective and replace_existing: true/);
	// The hidden turn tells the model the user asked, so the create_goal guideline is met.
	assert.match(sent.message.content, /The user ran \/goal/);
	assert.match(sent.message.content, /already confirmed replacing it/);
	assert.match(sent.message.content, /not added scope/);
	assert.match(sent.message.content, /For other work/);
	assert.match(sent.message.content, /ask the user one question, in the question format your instructions or skills set/);
	assert.match(sent.message.content, /After the answer, author and create the goal/);
	assert.match(sent.message.content, /the work starts in the next turn/);
	assert.deepEqual(ctx.notes.at(-1), {
		message: "Writing the goal from that task.",
		level: undefined,
	});
});

test("/goal asks before replacing an active goal", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const ctx = createCtx();
	await emit(mock, "session_start", { reason: "startup" }, ctx);
	await execute(mock, "create_goal", { objective: "keep going" }, ctx);

	const questions = [];
	ctx.ui.confirm = async (title, body) => {
		questions.push({ title, body });
		return false;
	};
	await mock.commands.get("goal").handler("a brand new objective", ctx);
	assert.equal(questions.length, 1);
	assert.match(questions[0].body, /keep going/);
	assert.match(questions[0].body, /a brand new objective/);
	assert.equal(mock.messages.length, 0);
	assert.equal(goalStatus(await execute(mock, "get_goal", {}, ctx)), ACTIVE);

	ctx.ui.confirm = async () => true;
	await mock.commands.get("goal").handler("a brand new objective", ctx);
	assert.equal(mock.messages.length, 1);

	// The old goal waits, so a question from the authoring turn is not talked over.
	assert.equal(goalStatus(await execute(mock, "get_goal", {}, ctx)), PAUSED);
	await emit(mock, "agent_start", {}, ctx);
	await emit(mock, "agent_end", { messages: [reply(text("Which repo?"))] }, ctx);
	assert.equal(mock.messages.length, 1);
});

test("/goal discards replacement approval if the goal changes while confirmation is open", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const ctx = createCtx();
	await emit(mock, "session_start", { reason: "startup" }, ctx);
	await execute(mock, "create_goal", { objective: "keep going" }, ctx);

	let approve;
	ctx.ui.confirm = () => new Promise((resolve) => (approve = resolve));
	const pending = mock.commands.get("goal").handler("a brand new objective", ctx);
	assert.equal(typeof approve, "function");
	await execute(mock, "update_goal", { status: "blocked", reason: "new information" }, ctx);
	approve(true);
	await pending;

	assert.equal(mock.messages.length, 0);
	assert.equal(goalStatus(await execute(mock, "get_goal", {}, ctx)), BLOCKED);
});

test("/goal discards replacement approval after the session branch changes", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	let branch = goalBranch("current branch");
	const ctx = createCtx();
	ctx.sessionManager.getBranch = () => branch;
	await emit(mock, "session_start", { reason: "resume" }, ctx);

	let approve;
	ctx.ui.confirm = () => new Promise((resolve) => (approve = resolve));
	const pending = mock.commands.get("goal").handler("replacement goal", ctx);
	assert.equal(typeof approve, "function");
	const otherGoal = { ...createThreadGoal("other branch"), status: PAUSED };
	branch = [{ type: "custom", customType: CUSTOM_ENTRY_TYPE, data: setEntry(otherGoal) }];
	await emit(mock, "session_tree", {}, ctx);
	const messagesBeforeApproval = mock.messages.length;

	approve(true);
	await pending;

	assert.equal(mock.messages.length, messagesBeforeApproval);
	assert.equal(goalStatus(await execute(mock, "get_goal", {}, ctx)), PAUSED);
	assert.match((await execute(mock, "get_goal", {}, ctx)).content[0].text, /other branch/);
});

test("create, continue, complete, and clear a goal end to end", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const ctx = createCtx();

	await emit(mock, "session_start", { reason: "startup" }, ctx);
	assert.equal(mock.messages.length, 0);

	await execute(mock, "create_goal", { objective: "ship the durable thing" }, ctx);
	assert.equal(mock.entries.at(-1).data.kind, "set");
	assert.equal(mock.entries.at(-1).data.goal.status, ACTIVE);

	const state = JSON.parse((await execute(mock, "get_goal", {}, ctx)).content[0].text);
	assert.equal(state.goal.objective, "ship the durable thing");

	// A productive agent run queues a continuation.
	await emit(mock, "agent_start", {}, ctx);
	await emit(mock, "agent_end", { messages: [toolCall("read", { path: "a.js" })] }, ctx);
	assert.equal(mock.messages.length, 1);
	assert.equal(mock.messages[0].options.triggerTurn, true);
	assert.match(mock.messages[0].message.content, /ship the durable thing/);

	// A continuation that adds no new call stays active and queues another.
	await emit(mock, "agent_start", {}, ctx);
	await emit(mock, "agent_end", { messages: [assistant()] }, ctx);
	assert.equal(goalStatus(await execute(mock, "get_goal", {}, ctx)), ACTIVE);
	assert.equal(mock.messages.length, 2);

	// Completion is terminal: no further continuation is queued.
	await execute(mock, "update_goal", { status: "complete" }, ctx);
	assert.equal(goalStatus(await execute(mock, "get_goal", {}, ctx)), COMPLETE);
	await emit(mock, "agent_start", {}, ctx);
	await emit(mock, "agent_end", { messages: [assistant()] }, ctx);
	assert.equal(mock.messages.length, 2);

	// The final goal survives replay from the session entries.
	const replayed = reconstructGoal(mock.entries);
	assert.equal(replayed.status, COMPLETE);

	await mock.commands.get("goal").handler("clear", ctx);
	assert.equal(goalStatus(await execute(mock, "get_goal", {}, ctx)), null);
	assert.equal(reconstructGoal(mock.entries), null);
});

test("aborted and errored runs pause the goal instead of continuing", async () => {
	for (const stopReason of ["aborted", "error"]) {
		const mock = createMockPi();
		piGoal(mock.api);
		const ctx = createCtx();
		await execute(mock, "create_goal", { objective: "work" }, ctx);
		await emit(mock, "agent_start", {}, ctx);
		await emit(mock, "agent_end", { messages: [assistant(stopReason)] }, ctx);
		await emit(mock, "agent_settled", {}, ctx);
		assert.equal(goalStatus(await execute(mock, "get_goal", {}, ctx)), PAUSED);
		assert.equal(mock.messages.length, 0);
	}
});

test("an errored run that pi retries successfully keeps the goal active", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const ctx = createCtx();
	await execute(mock, "create_goal", { objective: "work" }, ctx);
	await emit(mock, "agent_start", {}, ctx);
	await emit(mock, "agent_end", { messages: [assistant("error")] }, ctx);
	assert.equal(goalStatus(await execute(mock, "get_goal", {}, ctx)), ACTIVE);
	await emit(mock, "agent_end", { messages: [assistant()] }, ctx);
	await emit(mock, "agent_settled", {}, ctx);
	assert.equal(goalStatus(await execute(mock, "get_goal", {}, ctx)), ACTIVE);
	assert.equal(mock.messages.length, 1);
});

test("session_compact does not continue while an errored run is awaiting retry", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const ctx = createCtx(goalBranch("retry without duplicate work"));
	await emit(mock, "session_start", { reason: "resume" }, ctx);
	await emit(mock, "agent_start", {}, ctx);
	await emit(mock, "agent_end", { messages: [assistant("error")] }, ctx);
	assert.equal(mock.messages.length, 1);

	await emit(mock, "session_compact", { reason: "threshold", willRetry: true }, ctx);
	assert.equal(mock.messages.length, 1);
	assert.equal(goalStatus(await execute(mock, "get_goal", {}, ctx)), ACTIVE);

	await emit(mock, "agent_settled", {}, ctx);
	assert.equal(goalStatus(await execute(mock, "get_goal", {}, ctx)), PAUSED);
});

test("a blocked goal can be resumed", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const ctx = createCtx();
	await execute(mock, "create_goal", { objective: "work" }, ctx);
	await execute(mock, "update_goal", { status: "blocked", reason: "no access" }, ctx);
	await mock.commands.get("goal").handler("resume", ctx);
	assert.equal(goalStatus(await execute(mock, "get_goal", {}, ctx)), ACTIVE);
	assert.equal(mock.messages.length, 1);
});

test("/goal pause leaves a complete goal complete", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const ctx = createCtx();
	await execute(mock, "create_goal", { objective: "work" }, ctx);
	await execute(mock, "update_goal", { status: "complete" }, ctx);
	await mock.commands.get("goal").handler("pause", ctx);
	assert.equal(goalStatus(await execute(mock, "get_goal", {}, ctx)), COMPLETE);
});

test("update_goal blocked stops continuation", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const ctx = createCtx();
	await execute(mock, "create_goal", { objective: "work" }, ctx);
	await execute(mock, "update_goal", { status: "blocked", reason: "no access" }, ctx);
	const state = JSON.parse((await execute(mock, "get_goal", {}, ctx)).content[0].text);
	assert.equal(state.goal.status, BLOCKED);
	assert.equal(state.goal.reason, "no access");
});

test("create_goal cannot silently replace an active goal", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const ctx = createCtx();
	await execute(mock, "create_goal", { objective: "first" }, ctx);
	await assert.rejects(() => execute(mock, "create_goal", { objective: "second" }, ctx));
	await execute(mock, "create_goal", { objective: "second", replace_existing: true }, ctx);
	assert.equal(goalStatus(await execute(mock, "get_goal", {}, ctx)), ACTIVE);
	assert.match((await execute(mock, "get_goal", {}, ctx)).content[0].text, /second/);
});

test("session_start replays an active goal from the branch and continues", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const legacy = createThreadGoal("resume me");
	const ctx = createCtx([{ type: "custom", customType: CUSTOM_ENTRY_TYPE, data: setEntry(legacy) }]);
	await emit(mock, "session_start", { reason: "resume" }, ctx);
	assert.equal(mock.messages.length, 1);
	assert.match(mock.messages[0].message.content, /resume me/);
});

test("session_compact keeps the goal and re-injects its objective", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	// The goal entry survives compaction because it is in the branch; the
	// compaction entry itself carries no goal state.
	const active = createThreadGoal("survive compaction");
	const ctx = createCtx([
		{ type: "custom", customType: CUSTOM_ENTRY_TYPE, data: setEntry(active) },
		{ type: "compaction", summary: "..." },
	]);
	await emit(mock, "session_compact", { reason: "threshold", willRetry: false }, ctx);
	assert.equal(goalStatus(await execute(mock, "get_goal", {}, ctx)), ACTIVE);
	assert.equal(mock.messages.length, 1);
	assert.match(mock.messages[0].message.content, /survive compaction/);
});

test("session_compact does not continue a paused goal", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const paused = { ...createThreadGoal("paused goal"), status: PAUSED };
	const ctx = createCtx([{ type: "custom", customType: CUSTOM_ENTRY_TYPE, data: setEntry(paused) }]);
	await emit(mock, "session_compact", { reason: "threshold", willRetry: false }, ctx);
	assert.equal(mock.messages.length, 0);
});

test("a continuation run that adds no new call stays active", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const ctx = createCtx();
	await execute(mock, "create_goal", { objective: "work" }, ctx);

	// First run is productive and queues a continuation.
	await emit(mock, "agent_start", {}, ctx);
	await emit(mock, "agent_end", { messages: [toolCall("read", { path: "a.js" })] }, ctx);
	assert.equal(mock.messages.length, 1);

	// The continuation replies with text and uses no tools: stale, not paused.
	await emit(mock, "agent_start", {}, ctx);
	await emit(mock, "agent_end", { messages: [reply(text("thinking out loud"))] }, ctx);
	assert.equal(goalStatus(await execute(mock, "get_goal", {}, ctx)), ACTIVE);
	assert.equal(mock.messages.length, 2);
});

test("a busy runtime defers the continuation until it becomes idle", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const active = createThreadGoal("wait for idle");
	const ctx = createCtx([{ type: "custom", customType: CUSTOM_ENTRY_TYPE, data: setEntry(active) }]);
	ctx.isIdle = () => false;
	await emit(mock, "session_start", { reason: "resume" }, ctx);
	assert.equal(mock.messages.length, 0);
	ctx.isIdle = () => true;
	await sleep(700);
	assert.equal(mock.messages.length, 1);
});

test("update_goal is idempotent and does not append duplicate entries", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const ctx = createCtx();
	await execute(mock, "create_goal", { objective: "work" }, ctx);
	await execute(mock, "update_goal", { status: "complete" }, ctx);
	const afterFirst = mock.entries.length;
	await execute(mock, "update_goal", { status: "complete" }, ctx);
	assert.equal(mock.entries.length, afterFirst);
});

test("update_goal appends a requirement and re-injects it in the continuation", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const ctx = createCtx();
	await execute(mock, "create_goal", { objective: "ship the parser" }, ctx);
	const before = (await execute(mock, "get_goal", {}, ctx));
	const goalId = JSON.parse(before.content[0].text).goal.goalId;

	await execute(mock, "update_goal", { add_to_objective: "also update the docs" }, ctx);
	const after = JSON.parse((await execute(mock, "get_goal", {}, ctx)).content[0].text).goal;
	assert.equal(after.goalId, goalId);
	assert.equal(after.status, ACTIVE);
	assert.match(after.objective, /ship the parser/);
	assert.match(after.objective, /also update the docs/);

	// The next continuation carries the amended objective.
	await emit(mock, "agent_start", {}, ctx);
	await emit(mock, "agent_end", { messages: [assistant()] }, ctx);
	assert.equal(mock.messages.length, 1);
	assert.match(mock.messages[0].message.content, /also update the docs/);
});

test("update_goal requires status or add_to_objective", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const ctx = createCtx();
	await execute(mock, "create_goal", { objective: "work" }, ctx);
	await assert.rejects(() => execute(mock, "update_goal", {}, ctx));
});

function goalStatus(result) {
	return JSON.parse(result.content[0].text).goal?.status ?? null;
}

function toolCall(name, args) {
	return { role: "assistant", stopReason: "stop", content: [{ type: "toolCall", name, arguments: args }] };
}

function reply(...blocks) {
	return { role: "assistant", stopReason: "stop", content: blocks };
}

function text(value) {
	return { type: "text", text: value };
}

function goalBranch(objective = "keep going") {
	return [{ type: "custom", customType: CUSTOM_ENTRY_TYPE, data: setEntry(createThreadGoal(objective)) }];
}

// Streams a block in chunks, mirroring pi's cumulative message_update events.
async function streamReply(mock, ctx, type, value, step = 25) {
	const key = type === "text" ? "text" : "thinking";
	for (let end = step; end <= value.length; end += step) {
		await emit(
			mock,
			"message_update",
			{
				message: { role: "assistant", content: [{ type, [key]: value.slice(0, end) }] },
				assistantMessageEvent: { type: `${type}_delta`, contentIndex: 0, delta: value.slice(end - step, end) },
			},
			ctx,
		);
	}
}

async function guardStop(mock, ctx, type, value) {
	await emit(mock, "agent_start", {}, ctx);
	await streamReply(mock, ctx, type, value);
	await emit(
		mock,
		"agent_end",
		{ messages: [{ role: "assistant", stopReason: "aborted", content: [{ type, [type === "text" ? "text" : "thinking"]: value }] }] },
		ctx,
	);
}

test("repeated continuation runs get a corrective note and keep going", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const ctx = createCtx(goalBranch());
	await emit(mock, "session_start", { reason: "resume" }, ctx);

	// The first run introduces the call; the next three repeat it.
	for (let i = 0; i < 4; i++) {
		await emit(mock, "agent_start", {}, ctx);
		await emit(mock, "agent_end", { messages: [toolCall("read", { path: "a.js" })] }, ctx);
	}
	assert.match(mock.messages.at(-1).message.content, /no new tool calls/);
	assert.equal(goalStatus(await execute(mock, "get_goal", {}, ctx)), ACTIVE);
});

test("a new tool call resets the repeated-work counter", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const ctx = createCtx(goalBranch());
	await emit(mock, "session_start", { reason: "resume" }, ctx);
	const run = async (name, args) => {
		await emit(mock, "agent_start", {}, ctx);
		await emit(mock, "agent_end", { messages: [toolCall(name, args)] }, ctx);
	};
	await run("read", { path: "a.js" });
	await run("read", { path: "a.js" });
	await run("read", { path: "b.js" });
	await run("read", { path: "a.js" });
	await run("read", { path: "a.js" });
	assert.doesNotMatch(mock.messages.at(-1).message.content, /no new tool calls/);
});

test("repeated fires send a stronger note", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const ctx = createCtx(goalBranch());
	await emit(mock, "session_start", { reason: "resume" }, ctx);
	const runText = async (value) => {
		await emit(mock, "agent_start", {}, ctx);
		await emit(mock, "agent_end", { messages: [reply(text(value))] }, ctx);
	};
	await runText("one");
	await runText("two");
	await runText("three");
	assert.match(mock.messages.at(-1).message.content, /no new tool calls/);
	assert.doesNotMatch(mock.messages.at(-1).message.content, /reminder 2/);
	await runText("four");
	await runText("five");
	await runText("six");
	assert.match(mock.messages.at(-1).message.content, /reminder 2/);
	assert.match(mock.messages.at(-1).message.content, /If you cannot make progress, call update_goal with status "blocked"/);
	assert.equal(goalStatus(await execute(mock, "get_goal", {}, ctx)), ACTIVE);
});

test("the continuation prompt runs unattended and states the end rule once", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const ctx = createCtx(goalBranch());
	await emit(mock, "session_start", { reason: "resume" }, ctx);
	for (const value of ["one", "two", "three"]) {
		await emit(mock, "agent_start", {}, ctx);
		await emit(mock, "agent_end", { messages: [reply(text(value))] }, ctx);
	}
	const content = mock.messages.at(-1).message.content;
	assert.match(content, /no new tool calls/);
	assert.match(content, /sent automatically/);
	assert.match(content, /Do not stop to ask for confirmation/);
	assert.match(content, /Before you mark the goal complete/);
	assert.match(content, /needs a decision or input only the user can give/);
	assert.equal(content.match(/status "complete"/g).length, 1);
});

test("a compaction does not reset the stale counter", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const active = createThreadGoal("keep going");
	const ctx = createCtx([{ type: "custom", customType: CUSTOM_ENTRY_TYPE, data: setEntry(active) }]);
	await emit(mock, "session_start", { reason: "resume" }, ctx);
	const runText = async (value) => {
		await emit(mock, "agent_start", {}, ctx);
		await emit(mock, "agent_end", { messages: [reply(text(value))] }, ctx);
	};
	await runText("one");
	await runText("two");
	// An auto-compaction must not wipe the count.
	await emit(mock, "session_compact", { reason: "threshold", willRetry: false }, ctx);
	await runText("three");
	assert.match(mock.messages.at(-1).message.content, /no new tool calls/);
	assert.equal(goalStatus(await execute(mock, "get_goal", {}, ctx)), ACTIVE);
});

test("resume resets the stale counter", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const active = createThreadGoal("keep going");
	const ctx = createCtx([{ type: "custom", customType: CUSTOM_ENTRY_TYPE, data: setEntry(active) }]);
	await emit(mock, "session_start", { reason: "resume" }, ctx);
	const runText = async (value) => {
		await emit(mock, "agent_start", {}, ctx);
		await emit(mock, "agent_end", { messages: [reply(text(value))] }, ctx);
	};
	await runText("one");
	await runText("two");
	await mock.commands.get("goal").handler("pause", ctx);
	await mock.commands.get("goal").handler("resume", ctx);
	await runText("three");
	assert.doesNotMatch(mock.messages.at(-1).message.content, /no new tool calls/);
	assert.equal(goalStatus(await execute(mock, "get_goal", {}, ctx)), ACTIVE);
});

test("resume tells the agent the user resumed, once", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const active = createThreadGoal("keep going");
	const ctx = createCtx([{ type: "custom", customType: CUSTOM_ENTRY_TYPE, data: setEntry(active) }]);
	await emit(mock, "session_start", { reason: "resume" }, ctx);
	await mock.commands.get("goal").handler("pause", ctx);
	await mock.commands.get("goal").handler("resume", ctx);
	const content = mock.messages.at(-1).message.content;
	assert.match(content, /resumed_by_user="true"/);
	assert.match(content, /user just ran \/goal resume/);
	assert.doesNotMatch(content, /sent automatically/);
	// The note belongs to that one continuation only.
	await emit(mock, "agent_start", {}, ctx);
	await emit(mock, "agent_end", { messages: [reply(text("next"))] }, ctx);
	const next = mock.messages.at(-1).message.content;
	assert.doesNotMatch(next, /user just ran/);
	assert.doesNotMatch(next, /resumed_by_user/);
});

test("resume takes an instruction for the next step", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const active = createThreadGoal("keep going");
	const ctx = createCtx([{ type: "custom", customType: CUSTOM_ENTRY_TYPE, data: setEntry(active) }]);
	await emit(mock, "session_start", { reason: "resume" }, ctx);
	await mock.commands.get("goal").handler("pause", ctx);
	await mock.commands.get("goal").handler("resume  fix the flaky test first", ctx);
	const content = mock.messages.at(-1).message.content;
	assert.match(content, /resumed_by_user="true"/);
	assert.match(content, /fix the flaky test first/);
	// The goal itself is untouched, and the instruction does not repeat.
	assert.equal(goalStatus(await execute(mock, "get_goal", {}, ctx)), ACTIVE);
	await emit(mock, "agent_start", {}, ctx);
	await emit(mock, "agent_end", { messages: [reply(text("next"))] }, ctx);
	assert.doesNotMatch(mock.messages.at(-1).message.content, /fix the flaky test first/);
});

test("a resumed blocked goal carries the blocked reason", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const blocked = { ...createThreadGoal("keep going"), status: BLOCKED, reason: "missing credentials" };
	const ctx = createCtx([{ type: "custom", customType: CUSTOM_ENTRY_TYPE, data: setEntry(blocked) }]);
	await emit(mock, "session_start", { reason: "resume" }, ctx);
	await mock.commands.get("goal").handler("resume", ctx);
	assert.match(mock.messages.at(-1).message.content, /blocked for this reason before the resume: missing credentials/);
	assert.equal(goalStatus(await execute(mock, "get_goal", {}, ctx)), ACTIVE);
});

test("text-only continuation runs get a corrective note", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const ctx = createCtx(goalBranch());
	await emit(mock, "session_start", { reason: "resume" }, ctx);
	const runText = async (value) => {
		await emit(mock, "agent_start", {}, ctx);
		await emit(mock, "agent_end", { messages: [reply(text(value))] }, ctx);
	};
	await runText("first thoughts");
	await runText("second, different thoughts");
	assert.equal(goalStatus(await execute(mock, "get_goal", {}, ctx)), ACTIVE);
	assert.doesNotMatch(mock.messages.at(-1).message.content, /no new tool calls/);

	await runText("a third, again different");
	assert.match(mock.messages.at(-1).message.content, /no new tool calls/);
	assert.equal(goalStatus(await execute(mock, "get_goal", {}, ctx)), ACTIVE);
});

test("a goal tool with text is stale, not paused", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const ctx = createCtx(goalBranch());
	await emit(mock, "session_start", { reason: "resume" }, ctx);
	await emit(mock, "agent_start", {}, ctx);
	await emit(
		mock,
		"agent_end",
		{ messages: [reply({ type: "toolCall", name: "get_goal", arguments: {} }, text("still thinking"))] },
		ctx,
	);
	assert.equal(goalStatus(await execute(mock, "get_goal", {}, ctx)), ACTIVE);
	assert.equal(mock.messages.length, 2);
});

test("thinking-only continuation runs count as stale", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const ctx = createCtx(goalBranch());
	await emit(mock, "session_start", { reason: "resume" }, ctx);
	await emit(mock, "agent_start", {}, ctx);
	await emit(mock, "agent_end", { messages: [reply({ type: "thinking", thinking: "reasoning..." })] }, ctx);
	await emit(mock, "agent_start", {}, ctx);
	await emit(mock, "agent_end", { messages: [reply({ type: "thinking", thinking: "", redacted: true })] }, ctx);
	await emit(mock, "agent_start", {}, ctx);
	await emit(
		mock,
		"agent_end",
		{
			messages: [
				{ role: "assistant", stopReason: "length", content: [{ type: "thinking", thinking: "more reasoning..." }] },
			],
		},
		ctx,
	);
	assert.match(mock.messages.at(-1).message.content, /no new tool calls/);
	assert.equal(goalStatus(await execute(mock, "get_goal", {}, ctx)), ACTIVE);
});

test("a continuation run with blank output is stale too", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const ctx = createCtx(goalBranch());
	await emit(mock, "session_start", { reason: "resume" }, ctx);
	const runBlank = async () => {
		await emit(mock, "agent_start", {}, ctx);
		await emit(mock, "agent_end", { messages: [reply(text("   "), { type: "thinking", thinking: "" })] }, ctx);
	};
	await runBlank();
	await runBlank();
	await runBlank();
	assert.match(mock.messages.at(-1).message.content, /no new tool calls/);
	assert.equal(goalStatus(await execute(mock, "get_goal", {}, ctx)), ACTIVE);
});

test("a new tool call resets the counter around text", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const ctx = createCtx(goalBranch());
	await emit(mock, "session_start", { reason: "resume" }, ctx);
	const runWork = async (name, args, value) => {
		await emit(mock, "agent_start", {}, ctx);
		await emit(mock, "agent_end", { messages: [reply({ type: "toolCall", name, arguments: args }, text(value))] }, ctx);
	};
	await runWork("read", { path: "a.js" }, "one");
	await runWork("read", { path: "a.js" }, "two");
	await runWork("read", { path: "b.js" }, "three");
	await runWork("read", { path: "a.js" }, "four");
	await runWork("read", { path: "a.js" }, "five");
	assert.doesNotMatch(mock.messages.at(-1).message.content, /no new tool calls/);
});

test("a user message resets the repeated-work counter", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const ctx = createCtx(goalBranch());
	await emit(mock, "session_start", { reason: "resume" }, ctx);
	const runText = async (value) => {
		await emit(mock, "agent_start", {}, ctx);
		await emit(mock, "agent_end", { messages: [reply(text(value))] }, ctx);
	};
	await runText("one");
	await runText("two");
	await emit(mock, "agent_start", {}, ctx);
	await emit(mock, "agent_end", { messages: [{ role: "user", content: "skip docs" }, reply(text("ok"))] }, ctx);
	await runText("three");
	await runText("four");
	assert.doesNotMatch(mock.messages.at(-1).message.content, /no new tool calls/);
});

test("a busy runtime carries the note to the deferred continuation", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const active = createThreadGoal("keep going");
	const ctx = createCtx([{ type: "custom", customType: CUSTOM_ENTRY_TYPE, data: setEntry(active) }]);
	await emit(mock, "session_start", { reason: "resume" }, ctx);
	const runText = async (value) => {
		await emit(mock, "agent_start", {}, ctx);
		await emit(mock, "agent_end", { messages: [reply(text(value))] }, ctx);
	};
	await runText("one");
	await runText("two");

	// The third stale run fires while the runtime is busy: the note waits.
	ctx.isIdle = () => false;
	await emit(mock, "agent_start", {}, ctx);
	await emit(mock, "agent_end", { messages: [reply(text("three"))] }, ctx);
	assert.doesNotMatch(mock.messages.at(-1).message.content, /no new tool calls/);

	ctx.isIdle = () => true;
	await sleep(1500);
	assert.match(mock.messages.at(-1).message.content, /no new tool calls/);
});

test("a note does not leak to a replaced goal", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const active = createThreadGoal("keep going");
	const ctx = createCtx([{ type: "custom", customType: CUSTOM_ENTRY_TYPE, data: setEntry(active) }]);
	await emit(mock, "session_start", { reason: "resume" }, ctx);
	const runText = async (value) => {
		await emit(mock, "agent_start", {}, ctx);
		await emit(mock, "agent_end", { messages: [reply(text(value))] }, ctx);
	};
	await runText("one");
	await runText("two");

	// Fire the guard, then replace the goal before the note is sent.
	ctx.isIdle = () => false;
	await emit(mock, "agent_start", {}, ctx);
	await emit(mock, "agent_end", { messages: [reply(text("three"))] }, ctx);
	await execute(mock, "create_goal", { objective: "a brand new objective", replace_existing: true }, ctx);
	await emit(mock, "agent_end", { messages: [assistant()] }, ctx);

	ctx.isIdle = () => true;
	await sleep(1500);
	assert.doesNotMatch(mock.messages.at(-1).message.content, /no new tool calls/);
	assert.match(mock.messages.at(-1).message.content, /a brand new objective/);
});

test("a user run clears a pending note", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const active = createThreadGoal("keep going");
	const ctx = createCtx([{ type: "custom", customType: CUSTOM_ENTRY_TYPE, data: setEntry(active) }]);
	await emit(mock, "session_start", { reason: "resume" }, ctx);
	const runText = async (value) => {
		await emit(mock, "agent_start", {}, ctx);
		await emit(mock, "agent_end", { messages: [reply(text(value))] }, ctx);
	};
	await runText("one");
	await runText("two");

	// Fire the guard while the runtime is busy, so the note waits.
	ctx.isIdle = () => false;
	await emit(mock, "agent_start", {}, ctx);
	await emit(mock, "agent_end", { messages: [reply(text("three"))] }, ctx);

	// A user run supersedes the note.
	await emit(mock, "input", { text: "try the other file", source: "interactive" }, ctx);
	await emit(mock, "agent_start", {}, ctx);
	await emit(
		mock,
		"agent_end",
		{ messages: [{ role: "user", content: "try the other file" }, reply(text("ok"))] },
		ctx,
	);

	ctx.isIdle = () => true;
	await sleep(1500);
	assert.doesNotMatch(mock.messages.at(-1).message.content, /no new tool calls/);
});

test("a new call resets the escalation", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const ctx = createCtx(goalBranch());
	await emit(mock, "session_start", { reason: "resume" }, ctx);
	const runText = async (value) => {
		await emit(mock, "agent_start", {}, ctx);
		await emit(mock, "agent_end", { messages: [reply(text(value))] }, ctx);
	};
	await runText("one");
	await runText("two");
	await runText("three");
	assert.match(mock.messages.at(-1).message.content, /no new tool calls/);
	assert.doesNotMatch(mock.messages.at(-1).message.content, /reminder 2/);

	// A new tool call resets the escalation.
	await emit(mock, "agent_start", {}, ctx);
	await emit(mock, "agent_end", { messages: [toolCall("read", { path: "a.js" })] }, ctx);
	await runText("four");
	await runText("five");
	await runText("six");
	assert.match(mock.messages.at(-1).message.content, /no new tool calls/);
	assert.doesNotMatch(mock.messages.at(-1).message.content, /reminder 2/);
});

test("a create_goal replacement does not get the old note", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const active = createThreadGoal("keep going");
	const ctx = createCtx([{ type: "custom", customType: CUSTOM_ENTRY_TYPE, data: setEntry(active) }]);
	await emit(mock, "session_start", { reason: "resume" }, ctx);
	const runText = async (value) => {
		await emit(mock, "agent_start", {}, ctx);
		await emit(mock, "agent_end", { messages: [reply(text(value))] }, ctx);
	};
	await runText("one");
	await runText("two");

	ctx.isIdle = () => false;
	await emit(mock, "agent_start", {}, ctx);
	await emit(mock, "agent_end", { messages: [reply(text("three"))] }, ctx);
	await execute(mock, "create_goal", { objective: "a brand new objective", replace_existing: true }, ctx);
	await emit(mock, "agent_end", { messages: [assistant()] }, ctx);

	ctx.isIdle = () => true;
	await sleep(1500);
	assert.doesNotMatch(mock.messages.at(-1).message.content, /no new tool calls/);
	assert.match(mock.messages.at(-1).message.content, /a brand new objective/);
});

const repeatText = "wait ".repeat(100);

test("endsInRepeat needs three copies and ignores short blocks", () => {
	assert.equal(endsInRepeat("wait ".repeat(60)), true);
	assert.equal(endsInRepeat("wait ".repeat(59)), false);
	assert.equal(endsInRepeat("x".repeat(300)), true);
	assert.equal(endsInRepeat("x".repeat(299)), false);
	const line = `${"a log line that happens to be long enough to count as a block, ".repeat(2)}\n`;
	assert.equal(endsInRepeat(`start ${line}${line}`), false);
	assert.equal(endsInRepeat(`start ${line}${line}${line}`), true);
	assert.equal(endsInRepeat("A".repeat(1500) + "A".repeat(1500)), true);
	assert.equal(
		endsInRepeat(Array.from({ length: 200 }, (_, i) => `line ${i}\n`).join("")),
		false,
	);
});

test("a repeating text reply is cut off and the goal continues", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const active = createThreadGoal("keep going");
	const ctx = createCtx([{ type: "custom", customType: CUSTOM_ENTRY_TYPE, data: setEntry(active) }]);
	await emit(mock, "session_start", { reason: "resume" }, ctx);

	await guardStop(mock, ctx, "text", repeatText);
	assert.equal(ctx.aborts, 1);
	assert.equal(goalStatus(await execute(mock, "get_goal", {}, ctx)), ACTIVE);
	assert.match(mock.messages.at(-1).message.content, /kept repeating the same text/);
});

test("a repeating thinking block is cut off", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const active = createThreadGoal("keep going");
	const ctx = createCtx([{ type: "custom", customType: CUSTOM_ENTRY_TYPE, data: setEntry(active) }]);
	await emit(mock, "session_start", { reason: "resume" }, ctx);

	await guardStop(mock, ctx, "thinking", repeatText);
	assert.equal(ctx.aborts, 1);
	assert.equal(goalStatus(await execute(mock, "get_goal", {}, ctx)), ACTIVE);
});

test("deltas after a repeat stop do not abort again", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const active = createThreadGoal("keep going");
	const ctx = createCtx([{ type: "custom", customType: CUSTOM_ENTRY_TYPE, data: setEntry(active) }]);
	await emit(mock, "session_start", { reason: "resume" }, ctx);
	await emit(mock, "agent_start", {}, ctx);
	await streamReply(mock, ctx, "text", repeatText);
	assert.equal(ctx.aborts, 1);
	await streamReply(mock, ctx, "text", `${repeatText}wait `);
	assert.equal(ctx.aborts, 1);
});

test("a guard stop does not leak into the next run", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const active = createThreadGoal("keep going");
	const ctx = createCtx([{ type: "custom", customType: CUSTOM_ENTRY_TYPE, data: setEntry(active) }]);
	await emit(mock, "session_start", { reason: "resume" }, ctx);

	await guardStop(mock, ctx, "text", repeatText);
	assert.equal(goalStatus(await execute(mock, "get_goal", {}, ctx)), ACTIVE);

	// A plain abort in the next run still pauses.
	await emit(mock, "agent_start", {}, ctx);
	await emit(mock, "agent_end", { messages: [assistant("aborted")] }, ctx);
	assert.equal(goalStatus(await execute(mock, "get_goal", {}, ctx)), PAUSED);
});

test("two guard stops escalate the note", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const active = createThreadGoal("keep going");
	const ctx = createCtx([{ type: "custom", customType: CUSTOM_ENTRY_TYPE, data: setEntry(active) }]);
	await emit(mock, "session_start", { reason: "resume" }, ctx);

	await guardStop(mock, ctx, "text", repeatText);
	assert.doesNotMatch(mock.messages.at(-1).message.content, /reminder 2/);
	await guardStop(mock, ctx, "text", repeatText);
	assert.match(mock.messages.at(-1).message.content, /reminder 2/);
});

test("the streaming check is skipped outside an active goal continuation", async () => {
	// No goal.
	let mock = createMockPi();
	piGoal(mock.api);
	let ctx = createCtx();
	await emit(mock, "session_start", { reason: "startup" }, ctx);
	await emit(mock, "agent_start", {}, ctx);
	await streamReply(mock, ctx, "text", repeatText);
	assert.equal(ctx.aborts, 0);

	// A paused goal.
	mock = createMockPi();
	piGoal(mock.api);
	const paused = { ...createThreadGoal("keep going"), status: PAUSED };
	ctx = createCtx([{ type: "custom", customType: CUSTOM_ENTRY_TYPE, data: setEntry(paused) }]);
	await emit(mock, "session_start", { reason: "resume" }, ctx);
	await emit(mock, "agent_start", {}, ctx);
	await streamReply(mock, ctx, "text", repeatText);
	assert.equal(ctx.aborts, 0);

	// A user run while a goal is active, with no queued continuation.
	mock = createMockPi();
	piGoal(mock.api);
	ctx = createCtx();
	await execute(mock, "create_goal", { objective: "keep going" }, ctx);
	await emit(mock, "agent_start", {}, ctx);
	await streamReply(mock, ctx, "text", repeatText);
	assert.equal(ctx.aborts, 0);
});

test("a guard stop where the reply ends cleanly still continues", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const active = createThreadGoal("keep going");
	const ctx = createCtx([{ type: "custom", customType: CUSTOM_ENTRY_TYPE, data: setEntry(active) }]);
	await emit(mock, "session_start", { reason: "resume" }, ctx);

	await emit(mock, "agent_start", {}, ctx);
	await streamReply(mock, ctx, "text", repeatText);
	await emit(
		mock,
		"agent_end",
		{ messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: repeatText }] }] },
		ctx,
	);
	assert.equal(goalStatus(await execute(mock, "get_goal", {}, ctx)), ACTIVE);
	assert.match(mock.messages.at(-1).message.content, /kept repeating the same text/);
});

function jobs(mock, source, count) {
	for (const handler of mock.busHandlers.get("pi-background:jobs") ?? []) handler({ source, count });
}

async function activeGoal() {
	const mock = createMockPi();
	piGoal(mock.api);
	const ctx = createCtx(goalBranch());
	await emit(mock, "session_start", { reason: "resume" }, ctx);
	return { mock, ctx };
}

async function staleRun(mock, ctx) {
	await emit(mock, "agent_start", {}, ctx);
	await emit(mock, "agent_end", { messages: [reply(text("hm"))] }, ctx);
}

test("the guard never pauses the goal and tells the user when it fires", async () => {
	const { mock, ctx } = await activeGoal();
	for (let i = 0; i < 60; i++) await staleRun(mock, ctx);
	assert.equal(goalStatus(await execute(mock, "get_goal", {}, ctx)), ACTIVE);
	assert.equal(mock.messages.length, 61);
	assert.match(mock.messages.at(-1).message.content, /reminder 20/);
	assert.equal(ctx.notes.filter((note) => /loop guard/.test(note.message)).length, 20);
});

test("a retry inside a run keeps the stale count", async () => {
	const { mock, ctx } = await activeGoal();
	await staleRun(mock, ctx);
	await staleRun(mock, ctx);

	// pi retries in the same run: a second agent_start with nothing queued, no agent_settled.
	await emit(mock, "agent_start", {}, ctx);
	await emit(mock, "agent_end", { messages: [assistant("error")] }, ctx);
	await staleRun(mock, ctx);
	assert.match(mock.messages.at(-1).message.content, /no new tool calls/);
});

test("the streaming check stays on in a retried run", async () => {
	const { mock, ctx } = await activeGoal();
	await emit(mock, "agent_start", {}, ctx);
	await emit(mock, "agent_end", { messages: [assistant("error")] }, ctx);
	await emit(mock, "agent_start", {}, ctx);
	await streamReply(mock, ctx, "text", repeatText);
	assert.equal(ctx.aborts, 1);
});

test("a run started by a background result leaves the stale count", async () => {
	const { mock, ctx } = await activeGoal();
	await staleRun(mock, ctx);
	await emit(mock, "agent_settled", {}, ctx);

	// A result starts a run before the timer sends the next continuation.
	ctx.isIdle = () => false;
	await staleRun(mock, ctx);
	await emit(mock, "agent_settled", {}, ctx);
	await emit(mock, "agent_start", {}, ctx);
	await emit(mock, "agent_end", { messages: [{ role: "custom", content: "job done" }, reply(text("ok"))] }, ctx);
	await emit(mock, "agent_settled", {}, ctx);
	ctx.isIdle = () => true;
	await sleep(600);

	await staleRun(mock, ctx);
	assert.match(mock.messages.at(-1).message.content, /no new tool calls/);
});

test("a repeated call whose result changed counts as new", async () => {
	const { mock, ctx } = await activeGoal();
	const poll = (output) => [
		{ role: "assistant", stopReason: "stop", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "status" } }] },
		{ role: "toolResult", toolCallId: "c1", content: [{ type: "text", text: output }] },
	];
	for (let i = 0; i < 8; i++) {
		await emit(mock, "agent_start", {}, ctx);
		await emit(mock, "agent_end", { messages: poll(`step ${i}`) }, ctx);
	}
	assert.doesNotMatch(mock.messages.at(-1).message.content, /no new tool calls/);
	for (let i = 0; i < 3; i++) {
		await emit(mock, "agent_start", {}, ctx);
		await emit(mock, "agent_end", { messages: poll("step 7") }, ctx);
	}
	assert.match(mock.messages.at(-1).message.content, /no new tool calls/);
});

test("continuations wait for background jobs and resume when they end", async () => {
	const { mock, ctx } = await activeGoal();
	jobs(mock, "extension-a", 1);
	jobs(mock, "extension-b", 1);
	assert.match(ctx.ui.widgets.at(-1).lines[0], /waiting for background jobs/);

	await staleRun(mock, ctx);
	const sent = mock.messages.length;
	await staleRun(mock, ctx);
	await sleep(700);
	assert.equal(mock.messages.length, sent);

	jobs(mock, "extension-a", 0);
	await sleep(700);
	assert.equal(mock.messages.length, sent);

	jobs(mock, "extension-b", 0);
	await sleep(700);
	assert.equal(mock.messages.length, sent + 1);
	assert.equal(ctx.ui.widgets.at(-1).lines[0].trimEnd(), "Pursuing goal");
});

test("a message queued while idle does not hold the continuation", async () => {
	const mock = createMockPi();
	piGoal(mock.api);
	const ctx = createCtx(goalBranch());
	ctx.hasPendingMessages = () => true;
	await emit(mock, "session_start", { reason: "resume" }, ctx);
	assert.equal(mock.messages.length, 1);
});
