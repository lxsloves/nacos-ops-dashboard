"use strict";

// The broker and queue are deployment settings. Neither comes from a browser request.
async function readTransferQueues({ url, vhost, username, password, queueName }) {
  async function read(name) {
    try {
      const base = new URL(url);
      if (!["http:", "https:"].includes(base.protocol) || base.username || base.password ||
          base.search || base.hash || !vhost || !username || !password) return null;
      base.pathname = base.pathname.replace(/\/*$/, "/") + "api/queues/" +
        encodeURIComponent(vhost) + "/" + encodeURIComponent(name);
      const authorization = "Basic " + Buffer.from(username + ":" + password).toString("base64");
      const response = await fetch(base, {
        headers: { authorization }, redirect: "error", signal: AbortSignal.timeout(5000)
      });
      if (!response.ok) return null;
      const queue = await response.json();
      return queue?.name === name && queue.vhost === vhost ? queue : null;
    } catch {
      return null;
    }
  }
  const [main, retry, dead] = await Promise.all([read(queueName), read(queueName + ".retry"), read(queueName + ".dead")]);
  const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
  return { queueName, ready: count(main?.messages_ready), unacknowledged: count(main?.messages_unacknowledged),
    retry: count(retry?.messages), dead: count(dead?.messages) };
}

module.exports = { readTransferQueues };
