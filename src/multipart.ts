/** A form upload that streams one file from R2, so its size costs neither memory nor CPU time. */
export function multipartFile(file: R2ObjectBody, part: { field: string; filename: string; type: string }, fields: Record<string, string> = {}) {
  const boundary = `----file${crypto.randomUUID()}`;
  const enc = new TextEncoder();
  const head = enc.encode(
    Object.entries(fields)
      .map(([k, v]) => `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`)
      .join("") +
      `--${boundary}\r\nContent-Disposition: form-data; name="${part.field}"; filename="${part.filename}"\r\nContent-Type: ${part.type}\r\n\r\n`,
  );
  const tail = enc.encode(`\r\n--${boundary}--\r\n`);
  const { readable, writable } = new FixedLengthStream(head.length + file.size + tail.length);
  const pump = (async () => {
    const start = writable.getWriter();
    await start.write(head);
    start.releaseLock();
    await file.body.pipeTo(writable, { preventClose: true });
    const end = writable.getWriter();
    await end.write(tail);
    await end.close();
  })();
  // If the receiver answers early with an error, the pump fails too; the response is what matters.
  pump.catch(() => {});
  return { body: readable, contentType: `multipart/form-data; boundary=${boundary}` };
}
