// Helper thread: the same module on the shared memory with its own stack and thread-local storage.
// From the tinyasr web demo (https://github.com/dkaraush/tinyasr, GPL-3.0).
onmessage = ({ data: w }) => {
  const e = new WebAssembly.Instance(w.mod, { env: {
    memory: w.memory, now: () => performance.now() / 1000,
    parallel_for: () => { throw new Error("nested parallel step"); },
  } }).exports;
  e.__stack_pointer.value = w.top; e.__wasm_init_tls(w.tls);
  postMessage("up");
  const ctl = w.ctl, runTask = e.tinyasr_web_task;
  let seen = 0;
  for (;;) {
    for (let k = 0; Atomics.load(ctl, 0) === seen; k++) if (k > w.spin) Atomics.wait(ctl, 0, seen);
    seen = Atomics.load(ctl, 0);
    const n = ctl[1], task = ctl[4], ctx = ctl[5];
    for (;;) { const i = Atomics.add(ctl, 2, 1); if (i >= n) break; runTask(task, ctx, i); }
    Atomics.add(ctl, 3, 1); Atomics.notify(ctl, 3);
  }
};
