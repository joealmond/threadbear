// A node:test reporter that writes the test files with a failure, one
// path per line, and nothing else. check.sh runs the unit tests with it
// beside the spec reporter, so it can run just those files again, one at
// a time, when the whole suite under load failed tests that time out on a
// busy machine (6 Nov: six real-process tests took 13 to 145 s while other
// threads built the app). Plain .mjs so node loads it without a loader.
export default async function* failedFiles(source) {
  const files = new Set();
  // Before Node 24.22 a helper's test has no entryFile, only the helper as
  // its file: only the files run (those with an event for the file itself,
  // line 1) are written, and the test file's own failed test:complete
  // names it.
  const run = new Set();
  for await (const event of source) {
    const d = event.data;
    if (event.type === 'test:complete' && d.file && d.nesting === 0 && d.entryFile === undefined && (d.line ?? 1) === 1) {
      run.add(d.file);
      if (d.details?.passed === false) files.add(d.file);
    }
    // A file that fails to load reports a test:fail for the file itself,
    // with the same `file`, so it's caught here too. A test that a helper
    // the file imports defines has the helper as its `file`, and the test
    // file as `entryFile`: the test file is the one to run again.
    if (event.type === 'test:fail' && event.data.file) files.add(event.data.entryFile ?? event.data.file);
  }
  for (const f of files) if (run.size === 0 || run.has(f)) yield `${f}\n`;
}
