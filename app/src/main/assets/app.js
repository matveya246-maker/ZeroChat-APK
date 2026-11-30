const ADMIN_USER = 'kurs1o';

let myUser = localStorage.getItem('zc_username') || '';
let myName = localStorage.getItem('zc_name') || '';
let myAva = localStorage.getItem('zc_ava') || '';
let myPassHash = localStorage.getItem('zc_pass') || '';

let activeChat = null; // { type: 'dm'|'group'|'channel', id: string }
let typingTimer = null;
let usersMap = JSON.parse(localStorage.getItem('zc_users_cache') || '{}');
let roomsMap = JSON.parse(localStorage.getItem('zc_rooms_cache') || '{}');
let storiesMap = JSON.parse(localStorage.getItem('zc_stories_cache') || '{}');
let tagsMap = JSON.parse(localStorage.getItem('zc_tags_cache') || '{}');
let bansMap = JSON.parse(localStorage.getItem('zc_bans_cache') || '{}');
let mutesMap = JSON.parse(localStorage.getItem('zc_mutes_cache') || '{}');
let presenceMap = {};
let allMsgs = JSON.parse(localStorage.getItem('zc_msgs_cache') || '{}');
let chatLocked = false;
let ws = null, pingId = 1, unreadCount = 0;

window.changeTheme = (t) => {
  document.body.className = (activeChat ? 'in-chat ' : '') + 'theme-' + t;
  localStorage.setItem('zc_theme', t);
};

function applyWallpaper(url) {
  const area = document.getElementById('chat-area');
  const ov = document.getElementById('chat-overlay');
  area.style.backgroundImage = url ? `url(${url})` : 'none';
  ov.style.display = url ? 'block' : 'none';
}

changeTheme(localStorage.getItem('zc_theme') || 'dark');
applyWallpaper(localStorage.getItem('zc_wall') || '');

async function hashPass(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

function playDing() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine'; osc.frequency.setValueAtTime(880, ctx.currentTime);
    gain.gain.setValueAtTime(0.08, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.25);
    osc.connect(gain); gain.connect(ctx.destination);
    osc.start(); osc.stop(ctx.currentTime + 0.25);
  } catch (_) {}
}

window.addEventListener('focus', () => { unreadCount = 0; document.title = 'ZeroChat'; });

function connectBroker() {
  ws = new WebSocket('wss://broker.emqx.io:8084/mqtt', 'mqtt');
  ws.binaryType = 'arraybuffer';

  ws.onopen = () => {
    const cid = 'zc3_' + myUser + '_' + Math.random().toString(36).slice(2, 6);
    const enc = new TextEncoder().encode(cid);
    const pkt = new Uint8Array(14 + enc.length);
    pkt.set([0x10, 12 + enc.length, 0, 4, 77, 81, 84, 84, 4, 2, 0, 60, 0, enc.length]);
    pkt.set(enc, 14);
    ws.send(pkt);
  };

  ws.onmessage = (e) => {
    const buf = new Uint8Array(e.data);
    if (buf[0] === 0x20) {
      subscribeTopic('zerotrace/v3/#');
      broadcastProfile(true);
      if (!window._pingLoop) window._pingLoop = setInterval(() => broadcastProfile(true), 3500);
    } else if ((buf[0] & 0xF0) === 0x30) {
      let pos = 1, mult = 1, len = 0, b;
      do { b = buf[pos++]; len += (b & 127) * mult; mult *= 128; } while ((b & 128) !== 0);
      const end = pos + len;
      const tLen = (buf[pos] << 8) | buf[pos + 1];
      pos += 2;
      const topic = new TextDecoder().decode(buf.slice(pos, pos + tLen));
      pos += tLen;
      if (buf[0] & 0x06) pos += 2;
      const payload = new TextDecoder().decode(buf.slice(pos, end));
      try { handleIncoming(topic, JSON.parse(payload)); } catch (_) {}
    }
  };
  ws.onclose = () => setTimeout(connectBroker, 2000);
}

function subscribeTopic(topic) {
  if (!ws || ws.readyState !== 1) return;
  const tb = new TextEncoder().encode(topic);
  const pkt = new Uint8Array(7 + tb.length);
  pkt.set([0x82, 5 + tb.length, 0, pingId++, 0, tb.length]);
  pkt.set(tb, 6); pkt[6 + tb.length] = 0;
  ws.send(pkt);
}

function publishMsg(topic, obj, retain = false) {
  if (!ws || ws.readyState !== 1) return;
  const tb = new TextEncoder().encode(topic);
  const pb = new TextEncoder().encode(JSON.stringify(obj));
  const rem = 2 + tb.length + pb.length;
  const header = [retain ? 0x31 : 0x30];
  let x = rem;
  do { let d = x % 128; x = Math.floor(x / 128); if (x > 0) d |= 128; header.push(d); } while (x > 0);
  const pkt = new Uint8Array(header.length + rem);
  pkt.set(header);
  let p = header.length;
  pkt[p++] = tb.length >> 8; pkt[p++] = tb.length & 0xFF;
  pkt.set(tb, p); p += tb.length;
  pkt.set(pb, p);
  ws.send(pkt);
}

function broadcastProfile(online) {
  publishMsg('zerotrace/v3/users/' + myUser, {
    username: myUser, name: myName, ava: myAva, passHash: myPassHash,
    online: online, last: Date.now(), typing: window._typingTo || ''
  }, true);
}

function handleIncoming(topic, data) {
  if (topic.startsWith('zerotrace/v3/users/')) {
    if (data.username) {
      usersMap[data.username] = data;
      presenceMap[data.username] = data;
      localStorage.setItem('zc_users_cache', JSON.stringify(usersMap));
      renderUsers(); renderStories(); updatePeerHeader();
    }
  } else if (topic === 'zerotrace/v3/msg/' + myUser) {
    saveMsg('dm_' + data.sender, data);
  } else if (topic.startsWith('zerotrace/v3/room_msg/')) {
    const rid = topic.split('/').pop();
    if (data.sender !== myUser) saveMsg('room_' + rid, data);
  } else if (topic.startsWith('zerotrace/v3/rooms/')) {
    if (data.id) {
      roomsMap[data.id] = data;
      localStorage.setItem('zc_rooms_cache', JSON.stringify(roomsMap));
      renderUsers();
    }
  } else if (topic.startsWith('zerotrace/v3/stories/')) {
    if (data.clear) { storiesMap = {}; }
    else if (data.user && (Date.now() - data.time < 86400000)) { storiesMap[data.user] = data; }
    localStorage.setItem('zc_stories_cache', JSON.stringify(storiesMap));
    renderStories();
  } else if (topic === 'zerotrace/v3/react') {
    applyReactionLocal(data.chatKey, data.msgId, data.emoji);
  } else if (topic === 'zerotrace/v3/call/' + myUser) {
    handleCallSignal(data);
  } else if (topic === 'zerotrace/v3/admin') {
    handleAdminEvent(data);
  }
}

window.login = async () => {
  const name = document.getElementById('reg-name').value.trim();
  const user = document.getElementById('reg-user').value.trim().toLowerCase().replace(/[^a-z0-9_]/g, '');
  const pass = document.getElementById('reg-pass').value;
  if (!name || !user || !pass) return alert('Заполни имя, @username и пароль!');
  if (bansMap[user]) return alert('Этот аккаунт заблокирован администратором.');

  const h = await hashPass(pass);
  if (usersMap[user] && usersMap[user].passHash && usersMap[user].passHash !== h) {
    return alert('Неверный пароль для аккаунта @' + user);
  }
  myName = name; myUser = user; myPassHash = h;
  localStorage.setItem('zc_name', myName);
  localStorage.setItem('zc_username', myUser);
  localStorage.setItem('zc_pass', myPassHash);
  startApp();
};

window.logout = () => {
  localStorage.removeItem('zc_username');
  localStorage.removeItem('zc_pass');
  location.reload();
};

function startApp() {
  if (bansMap[myUser]) { alert('Вы забанены администратором!'); return logout(); }
  document.getElementById('auth-screen').style.display = 'none';
  if (myUser === ADMIN_USER) document.getElementById('admin-rail-btn').style.display = 'flex';
  updateMyCard();
  renderStories();
  renderUsers();
  connectBroker();
}

function updateMyCard() {
  const tag = tagsMap[myUser] ? `<span class="user-tag">${tagsMap[myUser]}</span>` : '';
  document.getElementById('my-name').innerHTML = myName + tag;
  document.getElementById('my-username').innerText = '@' + myUser;
  const avaEl = document.getElementById('my-ava');
  if (myAva) { avaEl.style.backgroundImage = `url(${myAva})`; avaEl.innerText = ''; }
  else { avaEl.style.backgroundImage = ''; avaEl.innerText = myName ? myName[0].toUpperCase() : '?'; }
}

// Истории (Stories)
window.renderStories = () => {
  const bar = document.getElementById('stories-bar');
  bar.innerHTML = `
    <div class="story-item" onclick="document.getElementById('story-add-modal').style.display='flex'">
      <div class="story-ring add">+</div>
      <div class="story-name">Моя</div>
    </div>`;
  Object.values(storiesMap).filter(s => Date.now() - s.time < 86400000).forEach(s => {
    const u = usersMap[s.user] || { name: s.user, ava: '' };
    const avaSt = u.ava ? `style="background-image:url(${u.ava})"` : '';
    const avaTx = u.ava ? '' : u.name[0].toUpperCase();
    const div = document.createElement('div');
    div.className = 'story-item';
    div.onclick = () => viewStory(s);
    div.innerHTML = `<div class="story-ring"><div class="ava" ${avaSt}>${avaTx}</div></div><div class="story-name">${u.name}</div>`;
    bar.appendChild(div);
  });
};

window.publishStory = () => {
  const file = document.getElementById('story-file').files[0];
  const cap = document.getElementById('story-caption').value.trim();
  if (!file) return alert('Выбери картинку для истории!');
  compressImg(file, 720, url => {
    const st = { user: myUser, img: url, caption: cap, time: Date.now() };
    storiesMap[myUser] = st;
    localStorage.setItem('zc_stories_cache', JSON.stringify(storiesMap));
    publishMsg('zerotrace/v3/stories/' + myUser, st, true);
    document.getElementById('story-add-modal').style.display = 'none';
    renderStories();
  });
};

function viewStory(s) {
  const u = usersMap[s.user] || { name: s.user };
  document.getElementById('story-author').innerText = `${u.name} (@${s.user})`;
  document.getElementById('story-img').src = s.img;
  document.getElementById('story-text').innerText = s.caption || '';
  const modal = document.getElementById('story-view-modal');
  const prog = document.getElementById('story-progress');
  prog.style.transition = 'none'; prog.style.width = '0%';
  modal.style.display = 'flex';
  setTimeout(() => { prog.style.transition = 'width 5s linear'; prog.style.width = '100%'; }, 50);
  clearTimeout(window._stTimer);
  window._stTimer = setTimeout(() => { modal.style.display = 'none'; }, 5100);
}

// Группы и Каналы
window.openCreateRoom = () => document.getElementById('room-modal').style.display = 'flex';

window.createRoom = () => {
  const type = document.getElementById('room-type').value;
  const title = document.getElementById('room-title').value.trim();
  if (!title) return;
  const id = 'r_' + Date.now().toString(36);
  const room = { id, type, title, owner: myUser };
  roomsMap[id] = room;
  localStorage.setItem('zc_rooms_cache', JSON.stringify(roomsMap));
  publishMsg('zerotrace/v3/rooms/' + id, room, true);
  document.getElementById('room-modal').style.display = 'none';
  renderUsers();
  openChat('room', id);
};

function isOnline(user) {
  const st = presenceMap[user];
  return st && st.online && (Date.now() - st.last < 12000);
}

window.renderUsers = () => {
  const q = document.getElementById('search-input').value.trim().toLowerCase().replace('@', '');
  const list = document.getElementById('users-list');
  list.innerHTML = `<div class="sec-title"><span>Группы и Каналы</span><button class="mini-add" onclick="openCreateRoom()">+</button></div>`;

  Object.values(roomsMap).filter(r => r.title.toLowerCase().includes(q)).forEach(r => {
    const div = document.createElement('div');
    div.className = 'u-item' + (activeChat?.id === r.id ? ' active' : '');
    div.onclick = () => openChat('room', r.id);
    const icon = r.type === 'channel' ? '📢' : '👥';
    div.innerHTML = `<div class="ava">${icon}</div><div class="u-meta"><div class="u-name">${r.title}</div><div class="u-sub">${r.type === 'channel' ? 'Канал' : 'Группа'} • @${r.owner}</div></div>`;
    list.appendChild(div);
  });

  list.innerHTML += `<div class="sec-title"><span>Личные сообщения</span></div>`;
  Object.values(usersMap).filter(u => u.username && u.username !== myUser && (u.name.toLowerCase().includes(q) || u.username.includes(q))).forEach(u => {
    const on = isOnline(u.username);
    const tag = tagsMap[u.username] ? `<span class="user-tag">${tagsMap[u.username]}</span>` : '';
    const div = document.createElement('div');
    div.className = 'u-item' + (activeChat?.id === u.username ? ' active' : '');
    div.onclick = () => openChat('dm', u.username);
    const avaSt = u.ava ? `style="background-image:url(${u.ava})"` : '';
    const avaTx = u.ava ? '' : u.name[0].toUpperCase();
    div.innerHTML = `<div class="ava" ${avaSt}>${avaTx}<div class="dot ${on ? 'on' : ''}"></div></div><div class="u-meta"><div class="u-name">${u.name}${tag}</div><div class="u-sub">@${u.username} • ${on ? 'в сети' : 'офлайн'}</div></div>`;
    list.appendChild(div);
  });

  if (q && q !== myUser && !usersMap[q]) {
    const addDiv = document.createElement('div');
    addDiv.className = 'u-item'; addDiv.style.border = '1px dashed var(--accent)';
    addDiv.onclick = () => { usersMap[q] = { username: q, name: q, ava: '' }; openChat('dm', q); };
    addDiv.innerHTML = `<div class="ava">+</div><div class="u-meta"><div class="u-name">Написать @${q}</div><div class="u-sub">Открыть новый чат</div></div>`;
    list.appendChild(addDiv);
  }
};

window.openChat = (type, id) => {
  activeChat = { type, id };
  document.body.classList.add('in-chat');
  const footer = document.getElementById('chat-footer');
  const callBtns = document.getElementById('call-btns');
  const pAva = document.getElementById('peer-ava');

  if (type === 'dm') {
    const u = usersMap[id] || { name: id, username: id };
    const tag = tagsMap[id] ? ` [${tagsMap[id]}]` : '';
    document.getElementById('peer-name').innerText = `${u.name}${tag} (@${u.username})`;
    pAva.style.backgroundImage = u.ava ? `url(${u.ava})` : '';
    pAva.innerText = u.ava ? '' : u.name.toUpperCase();
    callBtns.style.display = 'flex';
    footer.style.display = 'flex';
  } else {
    const r = roomsMap[id];
    document.getElementById('peer-name').innerText = r.title;
    document.getElementById('peer-status').innerText = r.type === 'channel' ? 'Канал • пишет только автор' : 'Общая группа';
    pAva.style.backgroundImage = '';
    pAva.innerText = r.type === 'channel' ? '📢' : '👥';
    callBtns.style.display = 'none';
    footer.style.display = (r.type === 'group' || r.owner === myUser || myUser === ADMIN_USER) ? 'flex' : 'none';
  }
  renderUsers();
  updatePeerHeader();
  renderChatHistory();
};

function currentChatKey() { return activeChat ? `${activeChat.type}_${activeChat.id}` : ''; }

function renderChatHistory() {
  const box = document.getElementById('messages');
  box.innerHTML = '';
  const key = currentChatKey();
  (allMsgs[key] || []).forEach(m => {
    const mine = m.sender === myUser;
    const div = document.createElement('div');
    div.className = 'msg ' + (mine ? 'out' : 'in');
    const t = m.time ? new Date(m.time).toTimeString().slice(0, 5) : '';
    const tag = tagsMap[m.sender] ? `<span class="user-tag">${tagsMap[m.sender]}</span>` : '';
    const senderHtml = (!mine && activeChat.type === 'room') ? `<div class="msg-sender">${m.senderName || m.sender}${tag}</div>` : '';
    let reactsHtml = '<div class="react-bar">';
    ['❤️', '🔥', '😂'].forEach(em => {
      const cnt = (m.reacts && m.reacts[em]) || 0;
      reactsHtml += `<button class="react-btn" onclick="sendReact('${key}','${m.id}','${em}')">${em}${cnt ? ' ' + cnt : ''}</button>`;
    });
    reactsHtml += '</div>';

    div.innerHTML = senderHtml +
                    (m.img ? `<img src="${m.img}">` : '') +
                    (m.audio ? `<audio controls src="${m.audio}"></audio>` : '') +
                    (m.text ? `<div>${m.text.replace(/</g, '&lt;')}</div>` : '') +
                    reactsHtml +
                    `<div class="m-time">${t}${mine ? ' ✓✓' : ''}</div>`;
    box.appendChild(div);
  });
  box.scrollTop = box.scrollHeight;
}

function saveMsg(key, msgObj) {
  if (!allMsgs[key]) allMsgs[key] = [];
  allMsgs[key].push(msgObj);
  localStorage.setItem('zc_msgs_cache', JSON.stringify(allMsgs));
  if (currentChatKey() === key) renderChatHistory();
  if (msgObj.sender !== myUser) {
    playDing();
    if (!document.hasFocus()) { unreadCount++; document.title = `(${unreadCount}) Новое сообщение!`; }
  }
}

window.sendReact = (chatKey, msgId, emoji) => {
  applyReactionLocal(chatKey, msgId, emoji);
  publishMsg('zerotrace/v3/react', { chatKey, msgId, emoji });
};

function applyReactionLocal(chatKey, msgId, emoji) {
  const arr = allMsgs[chatKey] || [];
  const m = arr.find(x => x.id === msgId);
  if (m) {
    if (!m.reacts) m.reacts = {};
    m.reacts[emoji] = (m.reacts[emoji] || 0) + 1;
    localStorage.setItem('zc_msgs_cache', JSON.stringify(allMsgs));
    if (currentChatKey() === chatKey) renderChatHistory();
  }
}

window.closeChat = () => { activeChat = null; document.body.classList.remove('in-chat'); };

function updatePeerHeader() {
  if (!activeChat || activeChat.type !== 'dm') return;
  const st = presenceMap[activeChat.id];
  const el = document.getElementById('peer-status');
  if (st?.typing === myUser && isOnline(activeChat.id)) el.innerText = 'печатает...';
  else if (isOnline(activeChat.id)) el.innerText = 'в сети';
  else if (st?.last) el.innerText = 'был(а) в ' + new Date(st.last).toTimeString().slice(0, 5);
  else el.innerText = 'офлайн';
}

window.onTyping = () => {
  if (!activeChat || activeChat.type !== 'dm') return;
  window._typingTo = activeChat.id;
  broadcastProfile(true);
  clearTimeout(typingTimer);
  typingTimer = setTimeout(() => { window._typingTo = ''; broadcastProfile(true); }, 1800);
};

function canSend() {
  if (myUser === ADMIN_USER) return true;
  if (chatLocked) { alert('Чат временно заморожен администратором!'); return false; }
  if (mutesMap[myUser]) { alert('Вы находитесь в муте!'); return false; }
  return true;
}

function dispatchMessage(payload) {
  if (!activeChat || !canSend()) return;
  payload.id = Date.now() + '_' + Math.random().toString(36).slice(2, 6);
  payload.sender = myUser; payload.senderName = myName; payload.time = Date.now();
  if (activeChat.type === 'dm') {
    publishMsg('zerotrace/v3/msg/' + activeChat.id, payload);
    saveMsg('dm_' + activeChat.id, payload);
  } else {
    publishMsg('zerotrace/v3/room_msg/' + activeChat.id, payload);
    saveMsg('room_' + activeChat.id, payload);
  }
}

window.sendMsg = () => {
  const inp = document.getElementById('msg-input');
  const txt = inp.value.trim();
  if (!txt) return;
  inp.value = ''; window._typingTo = '';
  dispatchMessage({ text: txt });
};

function compressImg(file, maxW, cb) {
  const r = new FileReader();
  r.onload = e => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      const s = Math.min(maxW / img.width, 1);
      c.width = img.width * s; c.height = img.height * s;
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      cb(c.toDataURL('image/jpeg', 0.72));
    };
    img.src = e.target.result;
  };
  r.readAsDataURL(file);
}

window.sendImage = (inp) => {
  if (inp.files && inp.files) compressImg(inp.files, 550, url => dispatchMessage({ img: url }));
};

let mediaRec = null, voiceChunks = [];
window.toggleVoice = async () => {
  const btn = document.getElementById('mic-btn');
  if (mediaRec && mediaRec.state === 'recording') {
    mediaRec.stop(); btn.classList.remove('rec-active');
  } else {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      mediaRec = new MediaRecorder(stream);
      voiceChunks = [];
      mediaRec.ondataavailable = e => voiceChunks.push(e.data);
      mediaRec.onstop = () => {
        stream.getTracks().forEach(t => t.stop());
        const blob = new Blob(voiceChunks, { type: 'audio/webm' });
        const reader = new FileReader();
        reader.onload = () => dispatchMessage({ audio: reader.result });
        reader.readAsDataURL(blob);
      };
      mediaRec.start(); btn.classList.add('rec-active');
    } catch (_) { alert('Нет доступа к микрофону!'); }
  }
};

window.openSettings = () => {
  document.getElementById('set-name').value = myName;
  document.getElementById('theme-select').value = localStorage.getItem('zc_theme') || 'dark';
  document.getElementById('settings-modal').style.display = 'flex';
};
window.uploadAvatar = (inp) => {
  if (inp.files && inp.files) compressImg(inp.files, 120, url => { myAva = url; localStorage.setItem('zc_ava', url); updateMyCard(); });
};
window.uploadWallpaper = (inp) => {
  if (inp.files && inp.files) compressImg(inp.files, 1080, url => { localStorage.setItem('zc_wall', url); applyWallpaper(url); });
};
window.resetWallpaper = () => { localStorage.removeItem('zc_wall'); applyWallpaper(''); };
window.saveSettings = () => {
  const n = document.getElementById('set-name').value.trim();
  if (n) { myName = n; localStorage.setItem('zc_name', myName); }
  updateMyCard(); broadcastProfile(true);
  document.getElementById('settings-modal').style.display = 'none';
};

window.openAdmin = () => {
  if (myUser !== ADMIN_USER) return;
  const total = Object.keys(usersMap).length;
  const on = Object.keys(usersMap).filter(u => isOnline(u)).length;
  document.getElementById('adm-stats').innerText = `Онлайн: ${on} / Всего: ${total}`;
  const list = document.getElementById('adm-users-list');
  list.innerHTML = '';
  Object.values(usersMap).forEach(u => {
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;justify-content:space-between;align-items:center;padding:6px 0;border-bottom:1px solid var(--border);gap:6px;flex-wrap:wrap;';
    row.innerHTML = `
      <div><b>@${u.username}</b> (${u.name}) <span class="user-tag">${tagsMap[u.username] || 'без тега'}</span></div>
      <div style="display:flex;gap:4px;">
        <button class="call-btn" style="padding:3px 7px;font-size:12px;" onclick="adminSetTag('${u.username}')">🏷️ Тег</button>
        <button class="call-btn" style="padding:3px 7px;font-size:12px;" onclick="adminAction('kick','${u.username}')">👢 Кик</button>
        <button class="call-btn" style="padding:3px 7px;font-size:12px;" onclick="adminAction('mute','${u.username}')">${mutesMap[u.username] ? '🔊 Размут' : '🔇 Мут'}</button>
        <button class="call-btn" style="padding:3px 7px;font-size:12px;color:#DA373C;" onclick="adminAction('ban','${u.username}')">${bansMap[u.username] ? '✅ Разбан' : '🔨 Бан'}</button>
      </div>`;
    list.appendChild(row);
  });
  document.getElementById('admin-modal').style.display = 'flex';
};

window.adminBroadcast = () => {
  const txt = document.getElementById('adm-broadcast-txt').value.trim();
  if (txt) { publishMsg('zerotrace/v3/admin', { cmd: 'broadcast', text: txt }); document.getElementById('adm-broadcast-txt').value = ''; }
};
window.adminToggleLock = () => {
  chatLocked = !chatLocked;
  document.getElementById('adm-lock-btn').innerText = `🔒 Заморозить чаты: ${chatLocked ? 'ON' : 'OFF'}`;
  publishMsg('zerotrace/v3/admin', { cmd: 'lock', val: chatLocked });
};
window.adminForceMatrix = () => publishMsg('zerotrace/v3/admin', { cmd: 'theme', val: 'matrix' });
window.adminWipeAll = () => { if (confirm('Очистить переписки у всех?')) publishMsg('zerotrace/v3/admin', { cmd: 'wipe' }); };
window.adminClearStories = () => { publishMsg('zerotrace/v3/stories/clear', { clear: true }, true); storiesMap = {}; renderStories(); };

window.adminSetTag = (target) => {
  const t = prompt(`Введи тег для @${target} (оставь пустым, чтобы убрать):`, tagsMap[target] || '');
  if (t !== null) publishMsg('zerotrace/v3/admin', { cmd: 'tag', target, val: t.trim() });
};

window.adminAction = (act, target) => {
  publishMsg('zerotrace/v3/admin', { cmd: act, target });
  setTimeout(openAdmin, 200);
};

function handleAdminEvent(d) {
  if (d.cmd === 'broadcast') {
    document.getElementById('sys-banner-txt').innerText = '👑 АДМИН: ' + d.text;
    document.getElementById('sys-banner').style.display = 'block';
    playDing();
  } else if (d.cmd === 'lock') { chatLocked = d.val; }
  else if (d.cmd === 'theme') { changeTheme(d.val); }
  else if (d.cmd === 'wipe') { allMsgs = {}; localStorage.removeItem('zc_msgs_cache'); if (activeChat) renderChatHistory(); }
  else if (d.cmd === 'tag') {
    if (d.val) tagsMap[d.target] = d.val; else delete tagsMap[d.target];
    localStorage.setItem('zc_tags_cache', JSON.stringify(tagsMap));
    updateMyCard(); renderUsers(); if (activeChat) renderChatHistory();
  } else if (d.cmd === 'kick' && d.target === myUser) { alert('Администратор кикнул вас из сессии!'); logout(); }
  else if (d.cmd === 'mute') { mutesMap[d.target] = !mutesMap[d.target]; localStorage.setItem('zc_mutes_cache', JSON.stringify(mutesMap)); }
  else if (d.cmd === 'ban') {
    bansMap[d.target] = !bansMap[d.target]; localStorage.setItem('zc_bans_cache', JSON.stringify(bansMap));
    if (d.target === myUser && bansMap[myUser]) { alert('Вы забанены администратором!'); logout(); }
  }
}

let pc = null, localStream = null, callPeer = null;
const rtcConfig = { iceServers: [{ urls: 'stun:://google.com' }] };

window.startCall = async (withVideo) => {
  if (!activeChat || activeChat.type !== 'dm') return;
  callPeer = activeChat.id;
  document.getElementById('call-modal').style.display = 'flex';
  document.getElementById('call-title').innerText = 'Вызов @' + callPeer + '...';
  document.getElementById('answer-btn').style.display = 'none';
  localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: withVideo });
  document.getElementById('local-video').srcObject = localStream;
  pc = new RTCPeerConnection(rtcConfig);
  localStream.getTracks().forEach(t => pc.addTrack(t, localStream));
  pc.ontrack = e => { document.getElementById('remote-video').srcObject = e.streams; };
  pc.onicecandidate = e => { if (e.candidate) publishMsg('zerotrace/v3/call/' + callPeer, { type: 'ice', from: myUser, candidate: e.candidate }); };
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  publishMsg('zerotrace/v3/call/' + callPeer, { type: 'offer', from: myUser, video: withVideo, offer });
};

async function handleCallSignal(data) {
  if (data.type === 'offer' && !pc) {
    callPeer = data.from; window._incOffer = data;
    document.getElementById('call-modal').style.display = 'flex';
    document.getElementById('call-title').innerText = 'Входящий звонок от @' + callPeer;
    document.getElementById('answer-btn').style.display = 'inline-block';
  } else if (data.type === 'answer' && pc) {
    document.getElementById('call-title').innerText = 'Разговор с @' + callPeer;
    await pc.setRemoteDescription(new RTCSessionDescription(data.offer));
  } else if (data.type === 'ice' && pc) {
    await pc.addIceCandidate(new RTCIceCandidate(data.candidate)).catch(() => {});
  } else if (data.type === 'hangup') { endCallUI(); }
}

window.answerCall = async () => {
  const data = window._incOffer;
  document.getElementById('answer-btn').style.display = 'none';
  document.getElementById('call-title').innerText = 'Разговор с @' + callPeer;
  localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: data.video });
  document.getElementById('local-video').srcObject = localStream;
  pc = new RTCPeerConnection(rtcConfig);
  localStream.getTracks().forEach(t => pc.addTrack(t, localStream));
  pc.ontrack = e => { document.getElementById('remote-video').srcObject = e.streams; };
  pc.onicecandidate = e => { if (e.candidate) publishMsg('zerotrace/v3/call/' + callPeer, { type: 'ice', from: myUser, candidate: e.candidate }); };
  await pc.setRemoteDescription(new RTCSessionDescription(data.offer));
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  publishMsg('zerotrace/v3/call/' + callPeer, { type: 'answer', from: myUser, offer: answer });
};

function endCallUI() {
  if (localStream) localStream.getTracks().forEach(t => t.stop());
  if (pc) pc.close();
  pc = null; localStream = null; callPeer = null;
  document.getElementById('call-modal').style.display = 'none';
}

window.hangUp = () => {
  if (callPeer) publishMsg('zerotrace/v3/call/' + callPeer, { type: 'hangup', from: myUser });
  endCallUI();
};

const mc = document.getElementById('matrix-canvas'), mctx = mc.getContext('2d');
let mw, mh, mcols, mdrops, mtick = 0;
function mres() { mw = mc.width = innerWidth; mh = mc.height = innerHeight; mcols = Math.floor(mw / 16); mdrops = Array(mcols).fill(1); }
window.addEventListener('resize', mres); mres();
const mchars = '0123456789ABCDEFアイウエオカキクケコ';
function mloop() {
  mtick++;
  if (document.body.classList.contains('theme-matrix') && mtick % 2 === 0) {
    mctx.fillStyle = 'rgba(0,0,0,0.08)'; mctx.fillRect(0, 0, mw, mh);
    mctx.fillStyle = '#00FF41'; mctx.font = '15px monospace';
    for (let i = 0; i < mdrops.length; i++) {
      mctx.fillText(mchars[Math.floor(Math.random() * mchars.length)], i * 16, mdrops[i] * 16);
      if (mdrops[i] * 16 > mh && Math.random() > 0.975) mdrops[i] = 0;
      mdrops[i]++;
    }
  }
  requestAnimationFrame(mloop);
}
mloop();

if (myUser && myPassHash) startApp();

