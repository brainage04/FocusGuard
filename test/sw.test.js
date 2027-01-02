import assert from "node:assert/strict";
import { test } from "node:test";

const NOW = 10_000_000;
const MIN = 60_000;
const realSetImmediate = globalThis.setImmediate;
let importCount = 0;

function workState(seq) {
  return {
    version: 1,
    seq,
    writtenAt: NOW,
    phase: "work",
    phaseEnd: NOW + 60 * MIN,
    workEnd: NOW + 60 * MIN,
    nextBreakAt: NOW,
    overrideAt: null,
    reason: "workday"
  };
}

function breakState(seq) {
  return { ...workState(seq), phase: "break", phaseEnd: NOW + 30 * MIN };
}

function offState(seq) {
  return { ...workState(seq), phase: "off", phaseEnd: null, reason: "off" };
}

async function settle() {
  for (let round = 0; round < 3; round += 1) {
    await new Promise((resolve) => realSetImmediate(resolve));
  }
}

function createClock(start) {
  let now = start;
  let nextId = 1;
  const pending = new Map();
  return {
    now: () => now,
    setTimeout: (fn, ms) => {
      const id = nextId;
      nextId += 1;
      pending.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout: (id) => {
      pending.delete(id);
    },
    setInterval: (fn, ms) => {
      const id = nextId;
      nextId += 1;
      pending.set(id, { at: now + ms, fn });
      return id;
    },
    clearInterval: (id) => {
      pending.delete(id);
    }
  };
}

function readKeys(source, keys) {
  const copy = {};
  for (const key of Array.isArray(keys) ? keys : [keys]) {
    if (key in source) {
      copy[key] = source[key];
    }
  }
  return copy;
}

function createPort() {
  const messageListeners = [];
  const disconnectListeners = [];
  const sent = [];
  return {
    sent,
    onMessage: { addListener: (fn) => messageListeners.push(fn) },
    onDisconnect: { addListener: (fn) => disconnectListeners.push(fn) },
    postMessage: (message) => sent.push(message),
    emit: (message) => {
      for (const fn of messageListeners) {
        fn(message);
      }
    },
    disconnect: () => {
      for (const fn of disconnectListeners) {
        fn();
      }
    }
  };
}

function createChrome(options) {
  const local = { ...(options.stored ?? {}) };
  const session = { ...(options.session ?? {}) };
  const listeners = {
    message: [],
    alarm: [],
    beforeNavigate: [],
    committed: [],
    historyState: [],
    referenceFragment: [],
    tabUpdated: [],
    tabCreated: [],
    tabReplaced: [],
    tabRemoved: []
  };
  const localSets = [];
  const sessionSets = [];
  const updates = [];
  const queries = [];
  const alarmCreates = [];
  const ports = [];
  const pendingSets = options.deferSets ? [] : null;
  let alarm = options.alarm ? { ...options.alarm } : null;
  let resolveGet = null;

  const chrome = {
    runtime: {
      getURL: (path) => `chrome-extension://test/${path}`,
      connectNative: () => {
        const port = createPort();
        ports.push(port);
        return port;
      },
      onMessage: { addListener: (fn) => listeners.message.push(fn) },
      lastError: undefined
    },
    storage: {
      local: {
        get: (keys) => {
          if (options.deferGet) {
            return new Promise((resolve) => {
              resolveGet = () => resolve(readKeys(local, keys));
            });
          }
          return Promise.resolve(readKeys(local, keys));
        },
        set: (fields) => {
          const copy = { ...fields };
          localSets.push(copy);
          if (pendingSets) {
            return new Promise((resolve) => {
              pendingSets.push(() => {
                Object.assign(local, copy);
                resolve();
              });
            });
          }
          Object.assign(local, copy);
          return Promise.resolve();
        }
      },
      session: {
        get: (keys) => Promise.resolve(readKeys(session, keys)),
        set: (fields) => {
          const copy = { ...fields };
          sessionSets.push(copy);
          Object.assign(session, copy);
          return Promise.resolve();
        }
      }
    },
    alarms: {
      get: (name) => Promise.resolve(alarm && alarm.name === name ? { ...alarm } : null),
      create: (name, info) => {
        alarm = { name, ...info };
        alarmCreates.push({ name, info });
        return Promise.resolve();
      },
      onAlarm: { addListener: (fn) => listeners.alarm.push(fn) }
    },
    tabs: {
      query: (query) => {
        queries.push(query);
        return Promise.resolve((options.tabs ?? []).map((tab) => ({ ...tab })));
      },
      get: (id) => {
        const tab = (options.tabs ?? []).find((entry) => entry.id === id);
        return Promise.resolve(tab ? { ...tab } : undefined);
      },
      update: (id, props) => {
        updates.push({ id, ...props });
        return Promise.resolve();
      },
      sendMessage: () => Promise.reject(new Error("no receiver")),
      onUpdated: { addListener: (fn) => listeners.tabUpdated.push(fn) },
      onCreated: { addListener: (fn) => listeners.tabCreated.push(fn) },
      onReplaced: { addListener: (fn) => listeners.tabReplaced.push(fn) },
      onRemoved: { addListener: (fn) => listeners.tabRemoved.push(fn) }
    },
    debugger: {
      getTargets: () => Promise.resolve(options.targets ?? [])
    },
    webNavigation: {
      onBeforeNavigate: { addListener: (fn) => listeners.beforeNavigate.push(fn) },
      onCommitted: { addListener: (fn) => listeners.committed.push(fn) },
      onHistoryStateUpdated: { addListener: (fn) => listeners.historyState.push(fn) },
      onReferenceFragmentUpdated: { addListener: (fn) => listeners.referenceFragment.push(fn) }
    }
  };

  return {
    chrome,
    local,
    session,
    localSets,
    sessionSets,
    updates,
    queries,
    alarmCreates,
    ports,
    listeners,
    resolveGet: () => resolveGet?.(),
    flushSet: () => pendingSets?.shift()?.()
  };
}

function useFakeEnvironment(t) {
  const saved = {
    chrome: globalThis.chrome,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
    dateNow: Date.now
  };
  let clock = null;
  globalThis.setTimeout = (fn, ms) => clock.setTimeout(fn, ms);
  globalThis.clearTimeout = (id) => clock.clearTimeout(id);
  globalThis.setInterval = (fn, ms) => clock.setInterval(fn, ms);
  globalThis.clearInterval = (id) => clock.clearInterval(id);
  Date.now = () => clock.now();
  t.after(() => {
    globalThis.setTimeout = saved.setTimeout;
    globalThis.clearTimeout = saved.clearTimeout;
    globalThis.setInterval = saved.setInterval;
    globalThis.clearInterval = saved.clearInterval;
    Date.now = saved.dateNow;
    if (saved.chrome === undefined) {
      delete globalThis.chrome;
    } else {
      globalThis.chrome = saved.chrome;
    }
  });
  return {
    async load(options = {}) {
      clock = createClock(options.now ?? NOW);
      const fake = createChrome(options);
      globalThis.chrome = fake.chrome;
      const caseId = importCount;
      importCount += 1;
      await import(`../src/sw.js?case=${caseId}`);
      return fake;
    }
  };
}

test("an alarm wake waits for the stored state before connecting to the host", async (t) => {
  const env = useFakeEnvironment(t);
  const fake = await env.load({ deferGet: true, stored: { state: workState(5) } });
  await settle();
  assert.equal(fake.ports.length, 0);

  fake.listeners.alarm[0]({ name: "keepalive" });
  await settle();
  assert.equal(fake.ports.length, 0);

  fake.resolveGet();
  await settle();
  assert.equal(fake.ports.length, 1);
});

test("a fresh state after wake is applied and a stale lower seq is ignored", async (t) => {
  const env = useFakeEnvironment(t);
  const fake = await env.load({
    stored: { state: offState(1) },
    tabs: [{ id: 3, url: "https://x.com/" }]
  });
  await settle();
  const port = fake.ports[0];
  assert.equal(fake.updates.length, 0);

  port.emit({ type: "state", state: workState(2), headless: false });
  await settle();
  assert.equal(fake.updates.length, 1);
  assert.equal(fake.updates[0].id, 3);
  assert.equal(
    fake.updates[0].url,
    `chrome-extension://test/src/blocked.html?u=${encodeURIComponent("https://x.com/")}`
  );
  assert.equal(fake.localSets.at(-1).state.seq, 2);

  port.emit({ type: "state", state: breakState(1), headless: true });
  await settle();
  assert.equal(fake.localSets.at(-1).state.seq, 2);
  assert.equal(fake.session.headless, true);
  assert.equal(fake.updates.length, 1);

  port.emit({ type: "down" });
  port.emit({ type: "state", state: breakState(3), headless: false });
  await settle();
  assert.equal(fake.localSets.at(-1).state.seq, 3);
  assert.equal(fake.localSets.at(-1).state.phase, "break");
  assert.equal(fake.session.headless, false);
});

test("the headless flag survives a worker restart within the browser session", async (t) => {
  const env = useFakeEnvironment(t);
  const first = await env.load({ stored: {} });
  await settle();
  first.ports[0].emit({ type: "state", state: workState(1), headless: true });
  await settle();
  assert.equal(first.session.headless, true);
  assert.equal(first.local.state.phase, "work");

  const second = await env.load({
    stored: first.local,
    session: first.session,
    tabs: [{ id: 7, url: "https://x.com/" }]
  });
  await settle();
  assert.deepEqual(second.updates, []);

  second.ports[0].emit({ type: "state", state: workState(1), headless: false });
  await settle();
  assert.equal(second.session.headless, false);
  assert.equal(second.updates.length, 1);
  assert.equal(second.updates[0].id, 7);
});

test("the keepalive alarm is kept when present, replaced when stale, and other alarms ignored", async (t) => {
  const env = useFakeEnvironment(t);
  const active = await env.load({ alarm: { name: "keepalive", periodInMinutes: 1 } });
  await settle();
  assert.equal(active.alarmCreates.length, 0);
  const queries = active.queries.length;

  active.listeners.alarm[0]({ name: "stale-alarm" });
  await settle();
  assert.equal(active.queries.length, queries);

  active.listeners.alarm[0]({ name: "keepalive" });
  await settle();
  assert.equal(active.queries.length, queries + 1);

  const stale = await env.load({ alarm: { name: "keepalive", periodInMinutes: 5 } });
  await settle();
  assert.deepEqual(stale.alarmCreates, [{ name: "keepalive", info: { periodInMinutes: 0.5 } }]);

  const missing = await env.load({});
  await settle();
  assert.deepEqual(missing.alarmCreates, [{ name: "keepalive", info: { periodInMinutes: 0.5 } }]);
});

test("storage writes keep the order states were accepted", async (t) => {
  const env = useFakeEnvironment(t);
  const fake = await env.load({ deferSets: true });
  await settle();
  const port = fake.ports[0];

  port.emit({ type: "state", state: workState(1), headless: false });
  await settle();
  port.emit({ type: "state", state: breakState(2), headless: false });
  await settle();
  assert.equal(fake.localSets.length, 1);
  assert.equal(fake.localSets[0].state.seq, 1);

  fake.flushSet();
  await settle();
  assert.equal(fake.localSets.length, 2);
  assert.equal(fake.localSets[1].state.seq, 2);

  fake.flushSet();
  await settle();
  assert.equal(fake.local.state.seq, 2);
  assert.equal(fake.local.state.phase, "break");
});

test("a break request on a fresh worker waits for the stored state and connection", async (t) => {
  const env = useFakeEnvironment(t);
  const fake = await env.load({ deferGet: true, stored: {} });
  await settle();
  const responses = [];

  const handled = fake.listeners.message[0]({ type: "break" }, {}, (reply) => {
    responses.push(reply);
  });
  assert.equal(handled, true);
  await settle();
  assert.deepEqual(responses, []);
  assert.equal(fake.ports.length, 0);

  fake.resolveGet();
  await settle();
  assert.equal(fake.ports.length, 1);
  const sent = fake.ports[0].sent;
  assert.equal(sent.length, 1);
  assert.equal(sent[0].cmd, "break");

  fake.ports[0].emit({ type: "reply", id: sent[0].id, ok: true });
  await settle();
  assert.deepEqual(responses, [{ ok: true, error: undefined }]);
});
