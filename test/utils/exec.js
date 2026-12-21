const { spawn } = require('child_process');
const debug = require('debug')('drachtio:server-test');

// Commands started here that have not exited yet. Each one runs in its own
// process group, so stopAll() can kill the shell and the sipp it started
// together. A sipp left running holds node open, and the run never ends.
const running = new Set();
// Bumped by stopAll(), so a command still waiting out its start delay is
// not started after the fixture that asked for it has ended.
let generation = 0;

module.exports = (cmd, opts) => {
  opts = opts || {} ;
  const startedIn = generation;
  return new Promise((resolve, reject) => {
    setTimeout(() => {
      if (startedIn !== generation) return reject(new Error(`not started, fixture ended: ${cmd}`));
      const child = spawn(cmd, {cwd: opts.cwd, shell: true, detached: true});
      running.add(child);
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (data) => stdout += data);
      child.stderr.on('data', (data) => stderr += data);
      child.on('error', (err) => {
        running.delete(child);
        reject(err);
      });
      child.on('close', (code, signal) => {
        running.delete(child);
        if (stdout) debug(stdout);
        if (stderr) debug(stderr);
        if (code === 0) return resolve();
        const err = new Error(`Command failed: ${cmd}\n${stderr}`);
        err.code = code;
        err.signal = signal;
        err.cmd = cmd;
        reject(err);
      });
    }, 750);
  });
};

// Kill every command started here that is still running, and cancel any
// still waiting to start.
module.exports.stopAll = () => {
  generation++;
  for (const child of running) {
    debug(`killing process group ${child.pid}: ${child.spawnargs.join(' ')}`);
    try { process.kill(-child.pid, 'SIGKILL'); } catch (e) { /* already gone */ }
  }
};

// Also on the way out (testbed.js turns SIGINT and SIGTERM into exit).
process.on('exit', module.exports.stopAll);
