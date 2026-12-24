globalThis.relay = {
  attach: (tabId) => chrome.debugger.attach({ tabId }, "1.3"),
  detach: (tabId) => chrome.debugger.detach({ tabId }),
  group: (tabIds) => chrome.tabs.group({ tabIds })
};

// Keeps the worker alive while the harness drives it over CDP.
setInterval(() => chrome.runtime.getPlatformInfo(), 20_000);
