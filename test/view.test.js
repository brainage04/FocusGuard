import assert from "node:assert/strict";
import { test } from "node:test";
import { keepRendered } from "../src/view.js";

test("keepRendered keeps a state change that arrives while the first read is pending", async (t) => {
  const saved = { chrome: globalThis.chrome, setInterval: globalThis.setInterval };
  let resolveGet = null;
  const listeners = [];
  globalThis.chrome = {
    storage: {
      local: {
        get: () =>
          new Promise((resolve) => {
            resolveGet = resolve;
          })
      },
      onChanged: {
        addListener: (fn) => {
          listeners.push(fn);
        }
      }
    }
  };
  let refresh = null;
  globalThis.setInterval = (fn) => {
    refresh = fn;
    return 1;
  };
  t.after(() => {
    globalThis.setInterval = saved.setInterval;
    if (saved.chrome === undefined) {
      delete globalThis.chrome;
    } else {
      globalThis.chrome = saved.chrome;
    }
  });

  const rendered = [];
  const done = keepRendered((state) => rendered.push(state));
  assert.equal(listeners.length, 1);
  const fresh = { phase: "work", seq: 2 };
  listeners[0]({ state: { newValue: fresh } }, "local");
  resolveGet({ state: { phase: "off", seq: 1 } });
  await done;
  assert.deepEqual(rendered, [fresh]);
  assert.equal(typeof refresh, "function");
  refresh();
  assert.equal(rendered.at(-1), fresh);
});
