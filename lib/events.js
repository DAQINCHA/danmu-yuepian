/**
 * SSE 广播中心。审片场景只需要服务端单向推送（谁发了弹幕 / 画笔），
 * 上行用普通 POST 就够，不必自己实现 WebSocket 握手。
 */
export function createEventHub({ projectIdOf } = {}) {
  const clients = new Set();

  const heartbeat = setInterval(() => {
    for (const client of clients) {
      try { client.res.write(': ping\n\n'); } catch { clients.delete(client); }
    }
  }, 25000);
  heartbeat.unref?.();

  // 带了 projectId 的事件只发给能看这个项目的人（锁着又没通行证的收不到）
  const visible = (client, data) => !(data && data.projectId && client.canSee && !client.canSee(data.projectId));
  function write(client, frame) {
    try { client.res.write(frame); } catch { clients.delete(client); }
  }
  function send(client, event, data) {
    if (visible(client, data)) write(client, `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  // 人数口径统一走 snapshot：同一人多个标签页只算一次，未署名按连接数算
  function count(videoId) { return snapshot(videoId).count; }

  /** 某支片当前的在线情况：按入场顺序去重的署名 + 未署名连接数 */
  function snapshot(videoId) {
    if (!videoId) return { videoId: '', count: 0, viewers: [], anon: 0, projectId: null };
    const viewers = [];
    let anon = 0;
    let projectId = null;
    let matched = false;
    for (const client of clients) {
      if (client.videoId !== videoId) continue;
      if (!matched) { projectId = client.projectId || null; matched = true; }
      if (!client.viewer) anon += 1;
      else if (!viewers.includes(client.viewer)) viewers.push(client.viewer);
    }
    if (!projectId) projectId = projectIdOf?.(videoId) || null;
    // 人数口径和名单一致：同一人开多个标签页只算一个，未署名按连接数算
    return { videoId, count: viewers.length + anon, viewers, anon, projectId };
  }

  function broadcast(event, data) {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of clients) if (visible(client, data)) write(client, frame);
  }

  function broadcastPresence(videoId, projectId = null) {
    if (!videoId) return;
    const snap = snapshot(videoId);
    if (projectId && !snap.projectId) snap.projectId = projectId;
    broadcast('presence', snap);
  }

  return {
    count, snapshot, broadcast, broadcastPresence,
    handle(req, res, videoId, canSee, viewer = '', projectId = null) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      try { res.write('retry: 3000\n\n'); } catch { return; }
      req.socket?.setTimeout?.(0);
      req.socket?.setNoDelay?.(true);
      // canSee 按连接时的通行证算一份；解锁后客户端会重连，够用
      const client = {
        res, videoId, canSee,
        viewer: String(viewer || '').trim().slice(0, 16),
        projectId: projectId || projectIdOf?.(videoId) || null,
      };
      clients.add(client);
      send(client, 'hello', snapshot(videoId));
      broadcastPresence(videoId);
      req.on('close', () => { clients.delete(client); broadcastPresence(videoId); });
    },
  };
}
