// Stand-ins for svg-render.child.js, selected by the spec through the
// SVG_RENDER_SCRIPT token. The behaviour comes from request.background.
const fs = require('node:fs');

process.once('message', (request) => {
  const [mode, arg] = String(request.background).split('|');
  const reply = (r) => process.send(r, () => process.exit(0));

  if (mode === 'hang') {
    // A busy loop: only SIGKILL can stop it, like a native filter primitive.
    fs.writeFileSync(arg, String(process.pid));
    for (;;) {
      /* spin */
    }
  } else if (mode === 'crash') {
    process.exit(3);
  } else if (mode === 'sleep') {
    setTimeout(
      () => reply({ ok: true, output: Buffer.from('done') }),
      Number(arg),
    );
  } else if (mode === 'env') {
    reply({
      ok: true,
      output: Buffer.from(JSON.stringify(Object.keys(process.env))),
    });
  } else if (mode === 'status') {
    reply({ ok: false, status: Number(arg), message: 'nope ' + arg });
  } else {
    reply({ ok: true, output: Buffer.from('ok') });
  }
});
