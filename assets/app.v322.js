/* ============================================================
 *  轻聊 · 前端逻辑
 *  手机号注册登录 / 按手机号加好友 / 实时收发文字、图片、视频、文件
 * ============================================================ */
(function () {
  'use strict';
  console.log('[chatapp] app.js build v322 loaded');

  var CFG = window.CHAT_CONFIG || {};

  // v321：API 域名从 api.fuyunchat.top 切到 chat.fuyunchat.top 后，
  // supabase-js 的 storageKey 按 URL 首段变化（sb-api-auth-token → sb-chat-auth-token）。
  // 老用户浏览器里只有旧 key 的登录态，新 key 为空 → 读不到 token → RPC/上传全 400 NOT_AUTH。
  // 这里在 createClient 之前把旧 key 的 session 搬到新 key（仅当新 key 为空时），实现无感迁移。
  (function migrateAuthSession() {
    try {
      // 当前实际使用的 key（由 createClient 的 URL 首段决定）
      var url = CFG.SUPABASE_URL || '';
      var hostSeg = '';
      try { hostSeg = new URL(url).hostname.split('.')[0]; } catch (e) {}
      var curKey = 'sb-' + hostSeg + '-auth-token';
      if (!hostSeg || !localStorage.getItem(curKey)) {
        // 收集所有历史 sb-*-auth-token（如 sb-api / sb-chat / 隧道随机域名）
        var found = null;
        for (var i = 0; i < localStorage.length; i++) {
          var k = localStorage.key(i);
          if (k && /^sb-.*-auth-token$/.test(k) && k !== curKey) {
            var raw = localStorage.getItem(k);
            if (raw) { found = raw; break; }
          }
        }
        // 也兼容最早的老版 key
        if (!found) found = localStorage.getItem('supabase.auth.token');
        if (found && curKey) {
          localStorage.setItem(curKey, found);
          console.log('[chatapp] migrated auth session -> ' + curKey);
        }
      }
    } catch (e) {}
  })();

  var PHONE_RE = /^1[3-9]\d{9}$/;

  // v290：运营商已放号号段（中国大陆）。号段未分配 = 该号码不可能在运营商注册过。
  // 注意：这里做的是「号段有效性」校验；真正的实号/实名开户状态查询需第三方
  // 号码认证 API（阿里云 / 腾讯云），需密钥与企业实名，暂未接入。
  var CARRIER_SEG = {
    '中国移动': ['134', '135', '136', '137', '138', '139', '147', '148', '150', '151', '152',
                 '157', '158', '159', '172', '178', '182', '183', '184', '187', '188',
                 '195', '197', '198'],
    '中国联通': ['130', '131', '132', '145', '146', '155', '156', '166', '167',
                 '175', '176', '185', '186', '196'],
    '中国电信': ['133', '149', '153', '162', '173', '174', '177', '180', '181',
                 '189', '190', '191', '193', '199'],
    '中国广电': ['192'],
    '虚拟运营商': ['165', '170', '171']
  };
  // 返回运营商名称；号码不属于任何已分配号段时返回 null（= 无效号）
  function phoneCarrierName(phone) {
    var p = String(phone || '').replace(/\D/g, '');
    if (p.length < 3) return null;
    var p3 = p.slice(0, 3);
    for (var k in CARRIER_SEG) {
      if (Object.prototype.hasOwnProperty.call(CARRIER_SEG, k) && CARRIER_SEG[k].indexOf(p3) >= 0) return k;
    }
    return null;
  }
  var AVATAR_COLORS = ['#4f7cf7', '#1d9e75', '#d85a30', '#7f77dd', '#d4537e', '#ba7517', '#378add'];

  var $ = function (id) { return document.getElementById(id); };

  /* 原生 <dialog> 弹窗开关（安全：重复打开/关闭不抛异常） */
  function showModal(id) { var m = $(id); if (m) { m.classList.add('open'); m.removeAttribute('hidden'); } }
  function hideModal(id) { var m = $(id); if (m) { m.classList.remove('open'); m.setAttribute('hidden', ''); } if (id === 'admin-panel') state.adminPanelOpen = false; }

  /* ---------- 配置检查 ---------- */
  var configured = CFG.SUPABASE_URL && CFG.SUPABASE_URL.indexOf('YOUR_') === -1 &&
                   CFG.SUPABASE_ANON_KEY && CFG.SUPABASE_ANON_KEY.indexOf('YOUR_') === -1;
  if (!configured) {
    $('config-warning').hidden = false;
    return;
  }

  // 兜底：若 supabase 库（本地 vendor 或 CDN）未加载成功，明确报错而非卡在“正在登录…”
  if (typeof window.supabase === 'undefined' || !window.supabase || !window.supabase.createClient) {
    var bw = document.getElementById('boot');
    if (bw) { bw.querySelector('.boot-text').textContent = '前端依赖加载失败：supabase 库未就绪'; }
    var cw = document.getElementById('config-warning');
    if (cw) {
      cw.hidden = false;
      cw.querySelector('span').textContent = '核心依赖 supabase.js 未能加载，请检查网络或刷新重试（建议硬刷新 Ctrl/Cmd+Shift+R）。';
    }
    console.error('[chatapp] supabase global missing — vendor script failed to load');
    return;
  }

  var sb = window.supabase.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false }
  });

  // Supabase JS 的 sb.rpc() 在某些环境下返回 thenable 而非完整 Promise，
  // 直接链式 .catch() 会报 "is not a function"。统一包装成真正 Promise。
  (function () {
    var orig = sb.rpc;
    sb.rpc = function () {
      return Promise.resolve(orig.apply(sb, arguments));
    };
  })();

  var BUCKET = CFG.BUCKET || 'chat-files';
  var LIMIT = CFG.HISTORY_LIMIT || 300;

  var state = {
    uid: null,
    profile: null,
    friends: [],        // { id, phone, nickname }
    incoming: [],       // 待我处理的好友申请（收到的，待同意）
    outgoing: [],       // 我发出的好友申请（等待中 / 被拒绝；被同意的不在列表）
    frPageOpen: false,  // 好友申请页面是否打开
    groups: [],         // { id, name, ownerId, memberIds, memberCount, iAmOwner }
    groupRemarks: {},    // { groupId: remark }  我给各群设置的个人备注（仅自己可见）
    groupNicknames: {},  // { groupId: { userId: nickname } }  群内昵称（对全群成员可见）
    drafts: {},          // { draftKey: { text, ts } }  聊天草稿缓存（服务端为准，跨设备同步）
    profilesById: {},   // uid -> { nickname, avatar_path, phone }
    active: null,       // 当前会话：好友对象或群组对象（type==='group'）
    chatVisible: false, // 聊天面板是否真正显示在眼前（openChat 设 true、返回列表/收起设 false）；
                        // 仅 state.active 不足以判断“正在看”，因为返回列表后 active 仍保留，
                        // 会导致误判“已打开该会话”而漏记未读 / 不浮顶
    unread: {},         // { peerId: number }  未读消息计数（好友或群）
    convTs: {},          // { convId: number }  会话“浮顶”时间戳；收到新消息或查看后设为 Date.now()，用于排序让它停留前置
    recallTimer: null,  // 定时刷新“撤回/删除”按钮的定时器
    urlCache: loadSignCache(),       // file_path -> signed url（v316：启动时从 localStorage 注水）
    channel: null,
    deviceToken: null,  // 本机设备会话 token（持久在 localStorage）
    heartbeat: null,    // 心跳定时器
    forceChangePwd: false, // 账号找回后强制改密码
    recPhone: '',
    recCode: '',
    lastActive: {},     // uid -> last_active ISO 时间（好友在线状态）
    onlineTimer: null,  // 在线状态轮询定时器
    presenceChannel: null, // 在线状态 Realtime 广播频道
    titlesMap: {},       // uid -> { primary:{titleId,titleName,frameColor,frameStyle}|null, primary2:{...}|null, admin:{...}|null, dev:{...}|null }
                         // primary=自选展示称号；admin=强制佩戴的「管理员」；dev=强制佩戴的「开发者」（专属头像框）
    gmAdminUid: null,    // 后端 gm_admin_uid() 返回的管理员 uid；未取到时回退到 GM_ADMIN_UID 常量
    forbiddenWords: [],  // 违禁词（小写），登录后从 forbidden_words 表拉取，发送消息时检测
    isAdmin: false,      // 是否持有「管理员」称号（侧边栏显示违禁接收入口的开关）
    isDev: false,        // 是否持有「开发者」称号（专属头像框）
    ownedTitles: [],     // 当前用户已拥有的全部称号名称
    adminTitleId: null,  // 「管理员」称号在 titles 表里的真实 id（按 id 判断强制佩戴，最可靠）
    devTitleId: null,    // 「开发者」称号在 titles 表里的真实 id
    hideDevTitle: false, // 是否隐藏「开发者」称号（仅影响展示，权限不变；管理员称号不可隐藏）
    devTitleRow: null,   // 最近一次查到的「开发者」称号行，用于隐藏开关即时切换展示
    profileTitleSig: {}, // uid -> 称号列签名（实时通道过滤用：仅称号变化才刷新）
    titleReloadTimer: {}, // uid -> 节流定时器，避免同一用户高频刷新
    devHiddenMap: {},    // uid -> boolean，记录每位用户的 hide_dev_title（影响所有 viewer）
    activeSenderIds: {}, // uid -> 1：当前会话（群聊含发言者）/ 群资料成员，称号变化需实时同步的人
    gmPollTimer: null,   // GM 看板轮询定时器
    bondMap: {},         // v299：uid -> { bond_type, icon, color, intimacy, bound_at } 我与该好友的亲密关系
    bondPendingIn: [],   // v299：我收到的待处理绑定申请
    bondTypes: [],       // v299：可选关系类型（预设 + GM 自定义）
    bondTimer: null,     // v299：关系数据轮询定时器
    bondTarget: null     // v299：当前关系弹窗对应的 peer
  };

  // 超过该时长未活跃即视为离线（与心跳 30s 间隔匹配，留足余量）
  var ONLINE_WINDOW_MS = 2 * 60 * 1000;

  /* ============================================================
   *  工具函数
   * ============================================================ */
  function toast(msg, ms) {
    var el = $('toast');
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(el._t);
    el._t = setTimeout(function () { el.hidden = true; }, ms || 2600);
  }

  function colorOf(seed) {
    var s = String(seed || ''), n = 0;
    for (var i = 0; i < s.length; i++) n = (n * 31 + s.charCodeAt(i)) >>> 0;
    return AVATAR_COLORS[n % AVATAR_COLORS.length];
  }

  function initialOf(name) { return (name || '?').trim().charAt(0).toUpperCase(); }

  /* 显示名：有备注时“备注名（对方昵称）”，否则显示昵称 */
  function displayName(peer) {
    if (peer.remark && peer.remark !== peer.nickname) {
      return peer.remark + '（' + peer.nickname + '）';
    }
    return peer.remark || peer.nickname || '用户';
  }

  /* 群聊显示名：有备注时「备注（群名）」，否则显示群名 */
  function groupDisplayName(g) {
    if (!g) return '群聊';
    return g.remark ? g.remark + '（' + g.name + '）' : (g.name || '未命名群聊');
  }

  /* 拉取我的所有群备注（后端 SQL 未执行时静默降级，不影响主流程） */
  function loadGroupRemarks() {
    return sb.rpc('get_my_group_remarks')
      .then(function (r) {
        if (r.error) throw r.error;
        state.groupRemarks = {};
        (r.data || []).forEach(function (row) {
          if (row.group_id && row.remark != null) state.groupRemarks[row.group_id] = row.remark;
        });
      })
      .catch(function () { state.groupRemarks = state.groupRemarks || {}; });
  }

  /* 取某群内某成员的群昵称（优先），取不到则回退到全局昵称 */
  function groupNicknameOf(gid, uid) {
    if (gid && uid && state.groupNicknames[gid] && state.groupNicknames[gid][uid]) {
      return state.groupNicknames[gid][uid];
    }
    var p = state.profilesById[uid];
    return p ? p.nickname : null;
  }

  /* 拉取某群所有成员的群昵称（后端 SQL 未执行时静默降级，不影响主流程） */
  function loadGroupNicknames(gid) {
    if (!gid) return Promise.resolve();
    return sb.rpc('get_group_nicknames', { p_group_id: gid })
      .then(function (r) {
        if (r.error) throw r.error;
        if (!state.groupNicknames[gid]) state.groupNicknames[gid] = {};
        (r.data || []).forEach(function (row) {
          if (row.user_id && row.nickname != null) state.groupNicknames[gid][row.user_id] = row.nickname;
        });
      })
      .catch(function () { state.groupNicknames[gid] = state.groupNicknames[gid] || {}; });
  }

  /* 群昵称数据到位后，刷新当前群聊的消息发送者名与（打开的）成员列表 */
  function refreshGroupNicknameDisplays(gid) {
    if (!gid) return;
    var box = $('messages');
    if (box && state.active && state.active.type === 'group' && state.active.id === gid) {
      var nodes = box.querySelectorAll('.msg.group-in');
      Array.prototype.forEach.call(nodes, function (n) {
        var uid = n.dataset.sender;
        if (!uid) return;
        var senderEl = n.querySelector('.msg-sender');
        var nm = groupNicknameOf(gid, uid) || '成员';
        if (senderEl) senderEl.textContent = nm;
      });
    }
    var modal = $('group-info-modal');
    if (modal && modal.classList.contains('open') && state.active && state.active.id === gid) {
      renderMemberList(state.active);
    }
  }

  /* ============================================================
   *  聊天草稿：存于服务端，跨设备 / 退出网页不丢失
   * ============================================================ */
  function draftKey(peerId, isGroup) { return (isGroup ? 'g:' : 'u:') + peerId; }

  function getDraft(peerId, isGroup) {
    var d = state.drafts[draftKey(peerId, isGroup)];
    return (d && d.text) ? d.text : '';
  }

  function setDraftCache(peerId, isGroup, text) {
    var k = draftKey(peerId, isGroup);
    if (text && text.trim()) state.drafts[k] = { text: text, ts: Date.now() };
    else delete state.drafts[k];
  }

  /* 拉取我的全部草稿（登录后一次性加载到本地缓存，供列表标记与打开会话恢复） */
  function loadMyDrafts() {
    return sb.rpc('get_my_drafts')
      .then(function (r) {
        if (r.error) throw r.error;
        state.drafts = {};
        (r.data || []).forEach(function (row) {
          if (row.peer_id) setDraftCache(row.peer_id, row.is_group, row.text || '');
        });
      })
      .catch(function () { state.drafts = state.drafts || {}; });
  }

  var pendingDraft = null;   // { peerId, isGroup, text }  等待 debounce 落库的草稿
  var draftSaveTimer = null;
  var quotingMsg = null;     // 当前正在引用的消息对象（发送时写入 quote 快照）

  function doSaveDraft(peerId, isGroup, text) {
    if (!peerId) return;
    var k = draftKey(peerId, isGroup);
    var existed = !!state.drafts[k];
    setDraftCache(peerId, isGroup, text);
    var nowExists = !!state.drafts[k];
    // 本地先写好，保证离线/断网也即时恢复；再尝试落库
    sb.rpc('save_my_draft', { p_peer: peerId, p_is_group: isGroup, p_text: text || '' })
      .catch(function () {});
    // 仅当“有无草稿”状态变化时才重绘会话列表（避免打字时反复重渲染）
    if (existed !== nowExists) renderConversations();
  }

  function scheduleSaveDraft(peerId, isGroup, text) {
    pendingDraft = { peerId: peerId, isGroup: isGroup, text: text };
    if (draftSaveTimer) clearTimeout(draftSaveTimer);
    draftSaveTimer = setTimeout(function () {
      draftSaveTimer = null;
      if (pendingDraft) {
        doSaveDraft(pendingDraft.peerId, pendingDraft.isGroup, pendingDraft.text);
        pendingDraft = null;
      }
    }, 600);
  }

  /* 立即把待保存的草稿落库（切换会话 / 页面隐藏前调用，防止丢失最后一次输入） */
  function flushDraft() {
    if (draftSaveTimer) { clearTimeout(draftSaveTimer); draftSaveTimer = null; }
    if (pendingDraft) {
      doSaveDraft(pendingDraft.peerId, pendingDraft.isGroup, pendingDraft.text);
      pendingDraft = null;
    }
  }

  /* 清空草稿（本地 + 服务端）。返回 Promise，便于发送失败时等待清空完成后再恢复草稿，
     避免“清空 RPC”与“恢复 RPC”并发导致服务端残留旧草稿。 */
  function clearDraft(peerId, isGroup) {
    if (!peerId) return Promise.resolve();
    var k = draftKey(peerId, isGroup);
    var existed = !!state.drafts[k];
    delete state.drafts[k];
    if (existed) renderConversations();
    return sb.rpc('save_my_draft', { p_peer: peerId, p_is_group: isGroup, p_text: '' })
      .catch(function () {});
  }

  /* textarea 自适应高度：空内容保底一行高度，防止 box-sizing 下 scrollHeight 为 0 塌缩 */
  function fitTextarea(ta) {
    if (!ta) return;
    ta.style.height = 'auto';
    var minH = 40; // 一行 + padding + border 的保底高度
    ta.style.height = Math.max(minH, Math.min(ta.scrollHeight, 120)) + 'px';
  }

  /* 其他设备（或本设备回声）的草稿变更：更新缓存并同步到输入框（非编辑态时） */
  function applyRemoteDraft(row, isDelete) {
    if (!row || !row.user_id || row.user_id !== state.uid) return;
    var k = draftKey(row.peer_id, row.is_group);
    // 发送消息过程中忽略旧草稿保存事件的回写，避免已清空的输入被 stale save_my_draft 恢复
    if (state.draftSendLock && state.draftSendLock[k]) return;
    var existed = !!state.drafts[k];
    setDraftCache(row.peer_id, row.is_group, isDelete ? '' : (row.text || ''));
    var nowExists = !!state.drafts[k];
    if (existed !== nowExists) renderConversations();
    var inp = $('msg-input');
    if (state.active && state.active.id === row.peer_id &&
        state.active.type === (row.is_group ? 'group' : 'friend') &&
        document.activeElement !== inp) {
      var t = getDraft(row.peer_id, row.is_group);
      inp.value = t || '';
      fitTextarea(inp);
    }
  }

  /* v309：头像图片缓存（path -> 已加载完成的 Image 元素）。
     会话列表一重渲染就会新建头像节点，若每次都走 new Image() + onload，
     头像会反复经历「色块 → 图片」的一帧闪烁（在线心跳 / 在线轮询触发重渲染时
     就表现为「好友列表头像一直刷新」）。命中缓存时直接 cloneNode 插入，
     浏览器从缓存取图，肉眼无闪烁。 */
  var _avatarImgCache = {};
  /* 图片下载并发池（v314）：隧道并发 ≥8 会雪崩（实测 20 张 123s、出现 120s 卡死），
   * 所以头像图也排队下载，一次最多 IMG_CONCURRENCY 张。命中已解码缓存的走同步分支不排队。
   */
  // v322：超时从 25s 提到 40s —— 跨域 + 签名往返 + 国内慢网络下，25s 偏短，
  // 有效头像偶发超时走 onFail（虽不 markBadPath，但本次显示失败、要等下次渲染）。
  var IMG_CONCURRENCY = 4, IMG_TIMEOUT = 40000;
  var _imgQueue = [], _imgActive = 0;
  /* v315：已知下载不到的 path（文件在迁移时没拉下来，storage 里只有元数据没有实体）。
   * 不记的话每个缺失头像都要白跑一趟签名+下载（经隧道各 ~2.4s），46 个就是几十秒。
   * 记下后直接走字母头像；用户重传成功时 dropAvatarCache 会清掉，允许重新加载。
   * v317：649 个迁移丢失文件正式放弃追回，_badPath 落 localStorage（带时间戳，
   * 7 天 TTL 过期重探一次，防把网络抖动误杀成永久缺失）。新会话/新设备不再重探。
   */
  var BADPATH_KEY = 'chatapp_badpath_v1';
  var BADPATH_TTL = 7 * 24 * 3600 * 1000;
  var _badPath = {};
  (function loadBadPath() {
    try {
      var saved = JSON.parse(localStorage.getItem(BADPATH_KEY) || '{}');
      var now = Date.now();
      for (var p in saved) {
        if (now - saved[p] < BADPATH_TTL) _badPath[p] = saved[p];
      }
    } catch (e) {}
  })();
  function saveBadPath() {
    try { localStorage.setItem(BADPATH_KEY, JSON.stringify(_badPath)); } catch (e) {}
  }
  function markBadPath(path) {
    _badPath[path] = Date.now();
    saveBadPath();
  }
  function unmarkBadPath(path) {
    if (!(path in _badPath)) return;
    delete _badPath[path];
    saveBadPath();
  }

  function pumpImg() {
    while (_imgActive < IMG_CONCURRENCY && _imgQueue.length) {
      _imgActive++;
      loadOneImg(_imgQueue.shift());
    }
  }

  function loadOneImg(it) {
    var settled = false;
    var timer = setTimeout(function () {
      if (settled) return;
      settled = true;
      _imgActive--; pumpImg();
      it.onFail();
    }, IMG_TIMEOUT);
    var im = new Image();
    im.className = 'avatar-img';
    im.alt = it.name;
    im.onload = function () {
      if (settled) return;
      settled = true; clearTimeout(timer);
      _avatarImgCache[it.path] = im;   // 缓存已解码的图片，供后续 clone 复用
      _imgActive--; pumpImg();
      it.onReady(im);
    };
    im.onerror = function () {
      if (settled) return;
      settled = true; clearTimeout(timer);
      markBadPath(it.path);            // 文件缺失/损坏，7 天内（含跨会话）不再重试
      _imgActive--; pumpImg();
      it.onFail();
    };
    im.src = it.url;
  }

  function avatarImgFor(path, url, name, onReady, onFail) {
    var cached = _avatarImgCache[path];
    if (cached && cached.complete && cached.naturalWidth > 0) {
      var c = cached.cloneNode(false);
      c.className = 'avatar-img';
      c.alt = name;
      onReady(c);
      return;
    }
    _imgQueue.push({ path: path, url: url, name: name, onReady: onReady, onFail: onFail });
    pumpImg();
  }
  // 头像被用户更换 / 删除后清掉缓存，避免一直显示旧图。
  // v315：同时清掉 _badPath —— 迁移后大量 avatar_path 在 storage 里只有元数据没有实体，
  // 第一次加载失败就被记进 _badPath 走字母头像；用户重新传图后必须解禁，否则永远不显示。
  // v317：_badPath 已持久化，解禁同步写回 localStorage。
  function dropAvatarCache(path) {
    if (!path) return;
    delete _avatarImgCache[path];
    unmarkBadPath(path);          // 解禁坏路径（有效头像曾被误判时必需）
    delete state.urlCache[path];  // v322：清掉旧签名 URL（可能已过期或对应旧图），强制重新签名
    scheduleSignSave();
  }

  /* 统一渲染头像：有自定义头像图则显示图片，否则显示首字母色块 */
  function setAvatar(node, opts) {
    opts = opts || {};
    var name = opts.nickname || opts.phone || '?';
    var seed = opts.phone || name;
    // 保留右下角在线状态点：清空头像内容时跳过 .online-dot，
    // 否则（尤其带图片头像）图片加载完成或重渲染会把状态点连带删掉，
    // 表现为「隐藏称号后列表头像不显示在线状态圆点」
    var dot = node.querySelector('.online-dot');
    removeChildrenExcept(node, dot);
    node.style.background = colorOf(seed);
    if (opts.avatarPath) {
      signedUrl(opts.avatarPath).then(function (url) {
        if (!url) { setAvatarText(node, node.querySelector('.online-dot'), initialOf(name)); return; }
        // v309：命中已解码缓存时同步插入克隆节点，不再等 onload，消除闪烁
        avatarImgFor(opts.avatarPath, url, name, function (im) {
          var cur = node.querySelector('.online-dot');
          removeChildrenExcept(node, cur);
          node.style.background = 'transparent';
          if (cur && cur.parentNode === node) node.insertBefore(im, cur);
          else node.appendChild(im);
          if (cur && cur.parentNode !== node) node.appendChild(cur);
        }, function () {
          setAvatarText(node, node.querySelector('.online-dot'), initialOf(name));
        });
      });
    } else {
      setAvatarText(node, dot, initialOf(name));
    }
  }

  // 清空 node 的全部子节点，但保留 except（在线状态点）；若 except 被提前摘下则放回
  function removeChildrenExcept(node, except) {
    var c = node.childNodes, i;
    for (i = c.length - 1; i >= 0; i--) {
      if (c[i] === except) continue;
      node.removeChild(c[i]);
    }
    if (except && except.parentNode !== node) node.appendChild(except);
  }
  function setAvatarText(node, dot, txt) {
    removeChildrenExcept(node, dot);
    node.appendChild(document.createTextNode(txt));
    if (dot && dot.parentNode !== node) node.appendChild(dot);
  }

  // 群聊图标：有自定义图标则显示图片，否则回退到「群名首字 + 紫底」
  function setGroupAvatar(node, g) {
    if (!node) return;
    g = g || {};
    // 群图标不应带任何个人称号头像框（开发者/管理员/称号环），无论来自哪个调用点都先清除
    node.style.boxShadow = '';
    node.style.border = '';
    if (node.classList) {
      node.classList.remove('dev-frame');
      node.classList.remove('avatar-admin');
    }
    node.title = '';
    var name = g.remark || g.name || '群聊';
    node.textContent = '';
    node.style.background = '#7f77dd';
    var old = node.querySelector('img');
    domRemove(old);
    if (g.avatar) {
      signedUrl(g.avatar).then(function (url) {
        if (!url) { node.textContent = name.charAt(0); return; }
        // v309：同上，命中缓存直接克隆插入，避免群头像反复闪烁
        avatarImgFor(g.avatar, url, name, function (im) {
          node.textContent = '';
          node.style.background = 'transparent';
          node.appendChild(im);
        }, function () {
          node.textContent = name.charAt(0);
        });
      });
    } else {
      node.textContent = name.charAt(0);
    }
  }

  function maskPhone(p) {
    return p && p.length === 11 ? p.slice(0, 3) + '****' + p.slice(7) : (p || '');
  }

  function fmtSize(bytes) {
    if (!bytes && bytes !== 0) return '';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1048576) return (bytes / 1024).toFixed(0) + ' KB';
    return (bytes / 1048576).toFixed(1) + ' MB';
  }

  function fmtTime(iso) {
    var d = new Date(iso);
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  function dayKey(iso) {
    var d = new Date(iso);
    return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
  }

  function dayLabel(iso) {
    var d = new Date(iso), now = new Date();
    var today = dayKey(now.toISOString());
    var yest = new Date(now.getTime() - 86400000);
    if (dayKey(iso) === today) return '今天';
    if (dayKey(iso) === dayKey(yest.toISOString())) return '昨天';
    return (d.getMonth() + 1) + '月' + d.getDate() + '日';
  }

  function emailFor(phone) {
    return phone + '@' + (CFG.EMAIL_DOMAIN || 'chatapp.local');
  }

  function friendlyError(err) {
    var m = (err && (err.message || err.error_description)) || '操作失败，请重试';
    if (/Invalid login credentials/i.test(m)) return '手机号或密码不正确';
    if (/User already registered|already been registered/i.test(m)) return '该手机号已注册，请直接登录';
    if (/Password should be at least/i.test(m)) return '密码至少需要 6 位';
    if (/Email address .* is invalid|Email address is invalid/i.test(m))
      return '注册被邮箱格式校验拦截：请把 config.js 里的 EMAIL_DOMAIN 改成 example.com 再试';
    // v315：先精确匹配 profiles_phone_key（注册/改手机号场景），
    // 其余 duplicate key 一律给通用文案 —— 迁移后序列没对齐时 messages_pkey
    // 冲突曾被误报成「该手机号已被占用」，误导排查方向。
    if (/profiles_phone_key/i.test(m)) return '该手机号已被占用';
    if (/duplicate key/i.test(m)) return '数据冲突，请重试';
    if (/row-level security|violates row-level/i.test(m)) return '没有权限执行该操作（可能还不是好友）';
    if (/rate limit|too many/i.test(m)) return '操作太频繁，请稍后再试';
    if (/CANNOT_MUTE_SELF/.test(m)) return '不能禁言自己';
    if (/CANNOT_UNMUTE_SELF/.test(m)) return '不能解除自己的禁言';
    if (/ONLY_DEV_CAN_UNMUTE_ADMIN/.test(m)) return '该用户为管理员，仅开发者可解除其禁言';
    if (/DEV_TITLE_ADMIN_ONLY|系统称号/.test(m)) return '「开发者 / 次级开发者」为系统称号，仅站长可操作';
    if (/Failed to fetch|NetworkError/i.test(m)) return '网络连接失败，检查网络或 Supabase 地址是否正确';
    return m;
  }

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  // 聊天区「空会话」占位文案（清空聊天记录后也用它），统一常量避免各处硬编码写歪
  var EMPTY_TIP = '还没有消息，打个招呼吧';

  // 老 WebView（微信/QQ 内置浏览器）不支持 ChildNode.remove() / replaceWith()，
  // 直接调用会抛 TypeError 并中断整个回调，统一走 parentNode 兼容写法。
  function domRemove(node) {
    if (node && node.parentNode) node.parentNode.removeChild(node);
  }
  function domReplace(oldNode, newNode) {
    if (!oldNode || !oldNode.parentNode) return;
    if (newNode) oldNode.parentNode.replaceChild(newNode, oldNode);
    else oldNode.parentNode.removeChild(oldNode);
  }

  function fmtDateTime(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    function p(n) { return (n < 10 ? '0' : '') + n; }
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
           ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  /* ============================================================
   *  登录设备管理（查看 / 注销设备）
   * ============================================================ */
  function detectDeviceName() {
    var ua = navigator.userAgent || '';
    var os = '未知系统';
    if (/iPhone/.test(ua)) os = 'iPhone';
    else if (/iPad/.test(ua)) os = 'iPad';
    else if (/Android/.test(ua)) os = 'Android 设备';
    else if (/Windows Phone/.test(ua)) os = 'Windows Phone';
    else if (/Windows/.test(ua)) os = 'Windows';
    else if (/Mac OS X|Macintosh/.test(ua)) os = 'Mac';
    else if (/Linux/.test(ua)) os = 'Linux';
    var br = '浏览器';
    if (/Edg\//.test(ua)) br = 'Edge';
    else if (/OPR\//.test(ua)) br = 'Opera';
    else if (/Chrome\//.test(ua)) br = 'Chrome';
    else if (/Firefox\//.test(ua)) br = 'Firefox';
    else if (/Safari\//.test(ua)) br = 'Safari';
    return os + ' · ' + br;
  }

  function getDeviceToken() {
    try {
      var k = 'chatapp_device_token';
      var t = localStorage.getItem(k);
      if (!t) {
        t = (window.crypto && crypto.randomUUID) ? crypto.randomUUID()
            : Date.now() + '-' + Math.random().toString(36).slice(2);
        localStorage.setItem(k, t);
      }
      return t;
    } catch (e) { return 'anon-' + Math.random().toString(36).slice(2); }
  }

  /* ============================================================
   *  记住上次登录的手机号（用于自动预填，降低重新登录成本）
   *  说明：Supabase 已开启 persistSession，会话未过期时打开网页会
   *  自动恢复 session 直接登录（见 getSession 逻辑）。此处仅在
   *  WebView 清缓存导致 session 丢失时，帮助用户省去重输手机号。
   *  出于安全考虑，不保存密码，密码仍需手动输入。
   * ============================================================ */
  var ACCOUNTS_KEY = 'chatapp.accounts';          // JSON 数组，最新在前，保存登录过的账号
  var LAST_PHONE_KEY = 'chatapp.lastLoginPhone';  // 标记上次登录的账号（用于高亮/默认选中）

  // 记住一个登录过的账号：去重并放到列表最前，最多保留 8 个
  function rememberAccount(phone) {
    phone = (phone || '').trim();
    if (!phone) return;
    var list = getAccounts().filter(function (p) { return p !== phone; });
    list.unshift(phone);
    if (list.length > 8) list = list.slice(0, 8);
    try { localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(list)); } catch (e) {}
    try { localStorage.setItem(LAST_PHONE_KEY, phone); } catch (e) {}
  }
  function getAccounts() {
    try {
      var raw = localStorage.getItem(ACCOUNTS_KEY);
      if (!raw) return [];
      var arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr.filter(function (p) { return typeof p === 'string' && p; }) : [];
    } catch (e) { return []; }
  }
  function removeAccount(phone) {
    var list = getAccounts().filter(function (p) { return p !== phone; });
    try { localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(list)); } catch (e) {}
  }
  function getLastPhone() {
    try { return localStorage.getItem(LAST_PHONE_KEY) || ''; } catch (e) { return ''; }
  }

  // 被其他设备注销时，清掉本机「该账号」的登录痕迹：从账号列表移除、清除上次登录标记、
  // 清除本机设备令牌，使目标设备回到干净登录页且不再自动登录。仅作用于当前账号，不影响同机其他账号。
  function clearCurrentAccountLocal() {
    try {
      var phone = (state.profile && state.profile.phone) || getLastPhone();
      if (!phone) return;
      removeAccount(phone);
      if (getLastPhone() === phone) {
        try { localStorage.removeItem(LAST_PHONE_KEY); } catch (e) {}
      }
      try { localStorage.removeItem('chatapp_device_token'); } catch (e) {}
    } catch (e) {}
  }

  // 渲染登录页的「已登录账号」列表：点击账号自动填入手机号并聚焦密码框，
  // 密码需用户自行输入（出于安全不保存密码）。
  function renderAccountList() {
    var wrap = $('account-list');
    if (!wrap) return;
    var list = getAccounts();
    wrap.innerHTML = '';
    if (!list.length) { wrap.hidden = true; return; }
    wrap.hidden = false;
    wrap.appendChild(el('div', 'account-list-title', '选择账号'));
    var last = getLastPhone();
    list.forEach(function (phone) {
      var chip = el('button', 'account-chip' + (phone === last ? ' is-last' : ''), '');
      chip.type = 'button';
      chip.setAttribute('data-phone', phone);
      chip.appendChild(el('span', 'account-phone', phone));
      var del = el('span', 'account-del', '×');
      del.setAttribute('data-del', phone);
      del.title = '移除该账号';
      chip.appendChild(del);
      wrap.appendChild(chip);
    });
    var other = el('button', 'account-chip account-chip-other', '使用其他账号');
    other.type = 'button';
    other.setAttribute('data-other', '1');
    wrap.appendChild(other);
  }

  // 页面切回登录态时刷新账号列表，并默认填好“上次登录”的手机号
  function initLoginRemembered() {
    renderAccountList();
    var phone = getLastPhone() || getAccounts()[0] || '';
    if (phone) {
      $('login-phone').value = phone;
      try { $('login-password').focus(); } catch (e) {}
    }
  }

  // 登录页账号列表点击委托：删除账号 / 选中账号填入 / 使用其他账号
  function onAccountListClick(e) {
    function up(node, sel) {
      while (node && node.nodeType === 1) {
        if (node.matches && node.matches(sel)) return node;
        node = node.parentNode;
      }
      return null;
    }
    var del = up(e.target, '.account-del');
    if (del) {
      e.preventDefault();
      removeAccount(del.getAttribute('data-del'));
      renderAccountList();
      return;
    }
    var chip = up(e.target, '.account-chip');
    if (!chip) return;
    if (chip.getAttribute('data-other')) {
      $('login-phone').value = '';
      $('login-password').value = '';
      try { $('login-phone').focus(); } catch (e2) {}
      return;
    }
    var phone = chip.getAttribute('data-phone') || '';
    if (!phone) return;
    $('login-phone').value = phone;
    $('login-password').value = '';
    try { $('login-password').focus(); } catch (e2) {}
  }

  // 登录时记录本机设备；表不存在（未跑迁移）时静默失败，不影响登录
  function registerDeviceSession() {
    if (!state.uid) return;
    var token = getDeviceToken();
    state.deviceToken = token;
    sb.from('device_sessions').upsert({
      token: token,
      user_id: state.uid,
      device_name: detectDeviceName(),
      user_agent: navigator.userAgent || '',
      last_seen: new Date().toISOString()
    }, { onConflict: 'token' })
      .then(function (r) { if (r.error) console.warn('registerDeviceSession:', r.error.message); })
      .catch(function (e) { console.warn('registerDeviceSession failed:', e && e.message); });
    // 登录即标记在线
    touchLastActive();
  }

  // 每 15s 保活 + 检测本机行是否被注销（被踢则自动登出），并广播在线状态
  function startHeartbeat() {
    if (state.heartbeat) clearInterval(state.heartbeat);
    state.heartbeat = setInterval(function () {
      if (!state.uid || !state.deviceToken) return;
      var token = state.deviceToken;
      // 保活自己的在线状态
      touchLastActive();
      broadcastPresence();
      sb.from('device_sessions').update({ last_seen: new Date().toISOString() })
        .eq('token', token)
        .then(function (r) {
          if (r.error && /does not exist|relation/.test(r.error.message || '')) return;
          return sb.from('device_sessions').select('token').eq('token', token).maybeSingle();
        })
        .then(function (r) {
          if (r && r.data === null) {
            // 心跳兜底：本机设备行已不存在 → 立即下线并清除登录信息
            forceLogoutByRemote('你的账号已在其他设备被注销');
          } else if (r && r.error) {
            console.warn('heartbeat check:', r.error.message);
          }
        })
        .catch(function () {});
      // 群资料弹窗打开时，周期性刷新群成员在线状态
      if (state.active && state.active.type === 'group' &&
          $('group-info-modal') && $('group-info-modal').classList.contains('open')) {
        refreshGroupMembersOnline(state.active);
      }
    }, 15000);
  }

  // 上报自己的活跃时间（写入 profiles.last_active，仅自己的行受策略允许）
  function touchLastActive() {
    if (!state.uid) return;
    sb.from('profiles').update({ last_active: new Date().toISOString() })
      .eq('id', state.uid)
      .then(function (r) { if (r.error) console.warn('touchLastActive:', r.error.message); })
      .catch(function () {});
  }

  // 某 uid 当前是否在线（last_active 在窗口内）
  function isOnline(uid) {
    var t = state.lastActive[uid];
    if (!t) return false;
    var ms = Date.parse(t);
    if (isNaN(ms)) return false;
    return (Date.now() - ms) < ONLINE_WINDOW_MS;
  }

  // 在头像右下角追加在线状态点：在线绿点，离线灰点（始终显示）
  function addOnlineDot(av, uid) {
    if (!av) return;
    var old = av.querySelector('.online-dot');
    domRemove(old);
    var dot = el('span', 'online-dot');
    dot.classList.add(isOnline(uid) ? 'online' : 'offline');
    av.appendChild(dot);
  }

  // 根据 last_active 字符串判断在线（用于非 state.lastActive 来源的数据，如 GM 后台成员列表）
  function onlineFromIso(iso) {
    if (!iso) return false;
    var ms = Date.parse(iso);
    if (isNaN(ms)) return false;
    return (Date.now() - ms) < ONLINE_WINDOW_MS;
  }

  // 把 last_active 格式化成「在线 / X 分钟前 / X 小时前 / X 天前 / 从未上线」
  function onlineText(iso) {
    if (!iso) return '从未上线';
    var ms = Date.parse(iso);
    if (isNaN(ms)) return '离线';
    var diff = Date.now() - ms;
    if (diff < ONLINE_WINDOW_MS) return '在线';
    var mins = Math.floor(diff / 60000);
    if (mins < 60) return mins + ' 分钟前';
    var hrs = Math.floor(mins / 60);
    if (hrs < 24) return hrs + ' 小时前';
    var days = Math.floor(hrs / 24);
    return days + ' 天前';
  }

  /* v309：只更新会话列表里的在线小圆点，不整表重渲染（v310 起 refreshOnline 降为每 30s 轮询）。
     在线状态有两个周期性来源：refreshOnline() 每 30s 轮询一次，以及每个在线好友
     每 15s 广播一次 presence tick —— N 个好友就是每 15/N 秒触发一次。
     之前每次都 renderConversations() 全表重建，头像节点被反复销毁重建
     （色块 → 图片 → 色块），表现为「好友列表头像一直刷新」。
     列表排序只依赖 convTs，与在线状态无关，所以只改圆点 class 就够了。 */
  function refreshListOnlineDots() {
    var list = $('chat-list');
    if (!list) return;
    var rows = list.querySelectorAll('li[data-uid]');
    for (var i = 0; i < rows.length; i++) {
      var dot = rows[i].querySelector('.online-dot');
      if (!dot) continue;                       // 群聊行没有在线点
      var on = isOnline(rows[i].getAttribute('data-uid'));
      if (on) { dot.classList.add('online'); dot.classList.remove('offline'); }
      else { dot.classList.add('offline'); dot.classList.remove('online'); }
    }
  }

  // 拉取所有好友的在线状态：直接查 profiles（全员可读），失败则静默降级为全离线
  function refreshOnline() {
    var ids = state.friends.map(function (f) { return f.id; });
    if (!ids.length) return;
    sb.from('profiles').select('id, last_active').in('id', ids)
      .then(function (r) {
        if (r.error) return;
        var map = {};
        (r.data || []).forEach(function (p) { map[p.id] = p.last_active; });
        state.lastActive = map;
        refreshListOnlineDots();          // v309：只更新在线圆点，不再整表重渲染（避免头像反复重建闪烁）
        if (state.active && state.active.type === 'friend') updatePeerOnline();
      })
      .catch(function () {});
  }

  // 当前打开的好友聊天里，刷新头部在线指示（绿点 + “在线”文字）
  function updatePeerOnline() {
    if (!state.active || state.active.type !== 'friend') return;
    var av = $('peer-avatar');
    if (av) addOnlineDot(av, state.active.id);
    var ph = $('peer-phone');
    if (ph) {
      if (state.active.hide_phone) {
        ph.textContent = isOnline(state.active.id) ? '在线' : '';
      } else {
        ph.textContent = state.active.phone + (isOnline(state.active.id) ? ' · 在线' : '');
      }
    }
  }

  // 批量获取好友/自己/当前会话对象的展示称号（头像框渲染用）
  // 计算某用户称号列的签名（用于实时通道过滤，判断称号是否真的变化）
  // 也包含 hide_dev_title，确保某人切换隐藏开关时其他客户端能刷新
  function titleSigFromRow(t) {
    return [t.title_id, t.title2_id, t.admin_title_id, t.dev_title_id, t.hide_dev_title]
      .map(function (x) { return x == null ? null : x; }).join('|');
  }

  // 判断某用户是否设置了「隐藏开发者称号」（对任何 viewer 都生效）
  function isDevHidden(uid) {
    if (uid === state.uid) return !!state.hideDevTitle;
    return !!(state.devHiddenMap && state.devHiddenMap[uid]);
  }

  // 批量拉取指定用户的 hide_dev_title，写入 devHiddenMap（用于非自己用户的前端过滤兜底）
  function loadDevHiddenFlags(uids) {
    if (!uids || !uids.length) return Promise.resolve();
    var need = [];
    uids.forEach(function (id) { if (id && need.indexOf(id) < 0) need.push(id); });
    if (!need.length) return Promise.resolve();
    return sb.from('profiles')
      .select('id, hide_dev_title')
      .in('id', need)
      .then(function (r) {
        if (r.error) return;
        if (!state.devHiddenMap) state.devHiddenMap = {};
        (r.data || []).forEach(function (row) {
          state.devHiddenMap[row.id] = !!row.hide_dev_title;
        });
      })
      .catch(function () {});
  }

  // 他人（或自己）称号变更后，局部重拉该用户称号并重绘其显示
  function reloadTitleFor(uid) {
    if (!uid) return;
    sb.rpc('get_profiles_titles', { p_ids: [uid] })
      .then(function (r) {
        if (r.error) return;
        (r.data || []).forEach(function (t) {
          if (t.user_id !== uid) return;
          // 用本次 RPC 返回的权威 hide_dev_title 更新缓存（在 isDevHidden 判断之前），
          // 避免用旧缓存误把「取消隐藏」后的开发者框清空
          if (!state.devHiddenMap) state.devHiddenMap = {};
          state.devHiddenMap[uid] = !!t.hide_dev_title;
          var primary = t.title_id ? {
            titleId: t.title_id, titleName: t.title_name,
            frameColor: t.frame_color || '#ffd700', frameStyle: t.frame_style || 'ring'
          } : null;
          var primary2 = t.title2_id ? {
            titleId: t.title2_id, titleName: t.title2_name,
            frameColor: t.title2_color || '#ffd700', frameStyle: t.title2_frame || 'ring'
          } : null;
          var admin = t.admin_title_id ? {
            titleId: t.admin_title_id, titleName: t.admin_title_name,
            frameColor: t.admin_title_color || '#ffd700', frameStyle: t.admin_title_frame || 'ring'
          } : null;
          var dev = t.dev_title_id ? {
            titleId: t.dev_title_id, titleName: t.dev_title_name,
            frameColor: t.dev_title_color || '#7c4dff', frameStyle: 'dev'
          } : null;
          if (isDevHidden(uid)) {
            dev = null;
            if (isDevSlot(primary)) primary = null;
            if (isDevSlot(primary2)) primary2 = null;
          }
          state.titlesMap[uid] = { primary: primary, primary2: primary2, admin: admin, dev: dev };
          if (!state.profileTitleSig) state.profileTitleSig = {};
          state.profileTitleSig[uid] = titleSigFromRow(t);
        });
        // 顺手刷新该用户的 hide_dev_title 缓存，确保即时生效
        loadDevHiddenFlags([uid]).then(function () { refreshTitleUI(uid); });
      })
      .catch(function () {});
  }

  // 打开群资料时，把群成员（含非好友）的称号补拉到本地，再重绘成员列表
  function loadTitlesForGroupMembers(ids) {
    if (!ids || !ids.length) return Promise.resolve();
    var need = [];
    ids.forEach(function (id) { if (need.indexOf(id) < 0) need.push(id); });
    if (!need.length) return Promise.resolve();
    return sb.rpc('get_profiles_titles', { p_ids: need })
      .then(function (r) {
        if (r.error) return;
        (r.data || []).forEach(function (t) {
          var primary = t.title_id ? {
            titleId: t.title_id, titleName: t.title_name,
            frameColor: t.frame_color || '#ffd700', frameStyle: t.frame_style || 'ring'
          } : null;
          var primary2 = t.title2_id ? {
            titleId: t.title2_id, titleName: t.title2_name,
            frameColor: t.title2_color || '#ffd700', frameStyle: t.title2_frame || 'ring'
          } : null;
          var admin = t.admin_title_id ? {
            titleId: t.admin_title_id, titleName: t.admin_title_name,
            frameColor: t.admin_title_color || '#ffd700', frameStyle: t.admin_title_frame || 'ring'
          } : null;
          var dev = t.dev_title_id ? {
            titleId: t.dev_title_id, titleName: t.dev_title_name,
            frameColor: t.dev_title_color || '#7c4dff', frameStyle: 'dev'
          } : null;
          if (!!t.hide_dev_title) {
            dev = null;
            if (isDevSlot(primary)) primary = null;
            if (isDevSlot(primary2)) primary2 = null;
          }
          state.titlesMap[t.user_id] = { primary: primary, primary2: primary2, admin: admin, dev: dev };
          if (!state.profileTitleSig) state.profileTitleSig = {};
          state.profileTitleSig[t.user_id] = titleSigFromRow(t);
        });
      })
      .then(function () {
        return loadDevHiddenFlags(need);
      })
      .then(function () {
        // 若群资料弹窗正打开，补拉后重绘成员列表
        if ($('group-info-modal') && $('group-info-modal').classList.contains('open')) {
          var gid = $('group-info-modal').dataset.gid;
          var g = null;
          if (state.groups) {
            for (var gi = 0; gi < state.groups.length; gi++) {
              if (state.groups[gi].id === gid) { g = state.groups[gi]; break; }
            }
          }
          if (g) renderMemberList(g);
        }
      })
      .catch(function () {});
  }

  // 重绘某个用户的称号显示：侧边栏好友列表 + 自己 + 当前聊天头 + 群资料成员列表
  function refreshTitleUI(uid) {
    if (uid === state.uid) applySelfTitle();
    if (typeof renderConversations === 'function') renderConversations();
    if (state.active && state.active.type === 'friend' && state.active.id === uid) {
      var av = $('peer-avatar');
      if (av) applyTitleFrame(av, uid);
      var nm = $('peer-name');
      if (nm) addTitleBadge(nm, uid);
    }
    if ($('group-info-modal') && $('group-info-modal').classList.contains('open')) {
      var li = document.querySelector('.member-item[data-uid="' + uid + '"]');
      if (li) applyMemberItemTitles(li, uid);
    }
  }

  function applyMemberItemTitles(li, uid) {
    if (!li) return;
    var av = li.querySelector('.avatar');
    if (av) applyTitleFrame(av, uid);
    var nm = li.querySelector('.nm');
    if (nm) addTitleBadge(nm, uid);
  }

  function loadDisplayTitles() {
    var ids = [state.uid];
    state.friends.forEach(function (f) { ids.push(f.id); });
    if (state.active && state.active.type === 'friend') ids.push(state.active.id);
    if (!ids.length) return Promise.resolve();
    // 保留上一次由 refreshAdminStatus 兜底写入的自身强制称号，
    // 以防后端 get_profiles_titles 还是旧签名（无 admin_/dev_ 列）时被清空
    var selfPrev = (state.titlesMap && state.titlesMap[state.uid]) || null;
    return sb.rpc('get_profiles_titles', { p_ids: ids })
      .then(function (r) {
        if (r.error) throw r.error;
        var first = (r.data || [])[0];
        var hasAdminCol = !!first && Object.prototype.hasOwnProperty.call(first, 'admin_title_id');
        var hasDevCol   = !!first && Object.prototype.hasOwnProperty.call(first, 'dev_title_id');
        if (first && (!hasAdminCol || !hasDevCol)) {
          // 提示开发者：数据库函数还是旧版，他人的强制称号无法显示
          try {
            console.warn('[titles] get_profiles_titles 缺少 ' +
              (!hasAdminCol ? 'admin_title_* ' : '') + (!hasDevCol ? 'dev_title_* ' : '') +
              '列，请在 Supabase 执行 20260802_dev_title.sql');
          } catch (e) {}
        }
        state.titlesMap = {};
        (r.data || []).forEach(function (t) {
          var primary = t.title_id ? {
            titleId: t.title_id,
            titleName: t.title_name,
            frameColor: t.frame_color || '#ffd700',
            frameStyle: t.frame_style || 'ring'
          } : null;
          // 第二个自选称号（后端旧签名无此列时自动为 null）
          var primary2 = t.title2_id ? {
            titleId: t.title2_id,
            titleName: t.title2_name,
            frameColor: t.title2_color || '#ffd700',
            frameStyle: t.title2_frame || 'ring'
          } : null;
          var admin = t.admin_title_id ? {
            titleId: t.admin_title_id,
            titleName: t.admin_title_name,
            frameColor: t.admin_title_color || '#ffd700',
            frameStyle: t.admin_title_frame || 'ring'
          } : null;
          var dev = t.dev_title_id ? {
            titleId: t.dev_title_id,
            titleName: t.dev_title_name,
            frameColor: t.dev_title_color || '#7c4dff',
            frameStyle: 'dev'   // 开发者专属头像框，忽略 frame_style
          } : null;
          // 即便后端 get_profiles_titles 还是旧签名没过滤 hide_dev_title，前端也强制不展示
          if (!!t.hide_dev_title) {
            dev = null;
            // 防止开发者称号被错误戴到自选槽位后仍显示
            if (isDevSlot(primary)) primary = null;
            if (isDevSlot(primary2)) primary2 = null;
          }
          state.titlesMap[t.user_id] = { primary: primary, primary2: primary2, admin: admin, dev: dev };
          if (!state.profileTitleSig) state.profileTitleSig = {};
          state.profileTitleSig[t.user_id] = titleSigFromRow(t);
        });
        // 后端还是旧签名时，恢复自身兜底槽位，避免自己的强制称号消失
        if (selfPrev && state.titlesMap[state.uid]) {
          if (!hasAdminCol && selfPrev.admin) state.titlesMap[state.uid].admin = selfPrev.admin;
          if (!hasDevCol   && selfPrev.dev && !isDevHidden(state.uid)) state.titlesMap[state.uid].dev = selfPrev.dev;
        }
        return loadDevHiddenFlags(ids);
      })
      .then(function () {
        // 拉取完每个人的 hide_dev_title 后再统一渲染，确保隐藏状态被所有 viewer 尊重
        if (typeof renderConversations === 'function') renderConversations();
        applySelfTitle();
      })
      .catch(function () {
        // RPC 失败（如函数不存在）时保留已有兜底，不要清空
        state.titlesMap = state.titlesMap || {};
        if (selfPrev) state.titlesMap[state.uid] = selfPrev;
      });
  }

  // 强制佩戴的特殊称号名称（前端按名称精确匹配，不可自行取消佩戴）
  var FORCED_TITLES = ['开发者', '次级开发者', '管理员'];
  // v289：与「开发者」效果完全相同的称号（权限、强制展示、专属头像框、隐藏开关一致）
  var DEV_TITLE_NAMES = ['开发者', '次级开发者'];
  function isDevTitleName(n) { return DEV_TITLE_NAMES.indexOf(normTitleName(n)) >= 0; }
  // 判断称号名数组里是否含任一开发者称号
  function isDevTitleNameIn(list) {
    for (var i = 0; i < (list || []).length; i++) { if (isDevTitleName(list[i])) return true; }
    return false;
  }
  // 归一化称号名：去掉半角/全角空格、零宽字符、BOM，避免 DB 里名称带隐藏字符导致匹配失败
  function normTitleName(name) {
    return String(name == null ? '' : name)
      .replace(/[\s\u3000\u200b\u200c\u200d\ufeff]/g, '');
  }
  function isForcedTitle(name) { return FORCED_TITLES.indexOf(normTitleName(name)) >= 0; }
  // 同时用「称号 id」兜底判断（id 来自 refreshAdminStatus 实际查到的行，最可靠）
  function isForcedTitleRow(t) {
    if (!t) return false;
    if (t.id && (t.id === state.adminTitleId || t.id === state.devTitleId)) return true;
    return isForcedTitle(t.name);
  }
  // 判断一个展示槽位是否代表「开发者」称号（按 id 优先，按名称兜底）
  function isDevSlot(t) {
    if (!t) return false;
    if (state.devTitleId && t.titleId === state.devTitleId) return true;
    // v289：次级开发者与开发者同等
    return isDevTitleName(t.titleName);
  }

  // 把展示槽位合并成有序列表：开发者 > 管理员 > 自选1 > 自选2（按 titleId 去重）
  function titleSlots(uid) {
    var m = state.titlesMap && state.titlesMap[uid];
    if (!m) return [];
    var list = [];
    var seen = {};
    [m.dev, m.admin, m.primary, m.primary2].forEach(function (t) {
      if (!t || !t.titleId || seen[t.titleId]) return;
      seen[t.titleId] = 1;
      list.push(t);
    });
    // 最终兜底：开发者隐藏称号时，任何 viewer 都不展示开发者框/徽标
    //（按 frameStyle 过滤不够，需同时按 titleId / 名称过滤，防止开发者称号被手动戴到自选槽位后仍显示）
    if (isDevHidden(uid)) {
      list = list.filter(function (t) { return !isDevSlot(t); });
    }
    return list;
  }

  // 自选称号可同时佩戴的数量（管理员 / 开发者为强制展示，不占用名额）
  var MAX_CUSTOM_TITLES = 2;

  // 当前自己已佩戴的自选称号 id（有序，去重，不含强制称号）
  function wornTitleIds() {
    var m = state.titlesMap && state.titlesMap[state.uid];
    var ids = [];
    if (!m) return ids;
    [m.primary, m.primary2].forEach(function (t) {
      if (t && t.titleId && ids.indexOf(t.titleId) < 0) ids.push(t.titleId);
    });
    return ids;
  }

  // 用 id 列表就地重建自己的两个自选槽位（详情取自现有槽位，extra 为本次新佩戴的称号）
  function applyWornTitles(ids, extra) {
    state.titlesMap = state.titlesMap || {};
    var m = state.titlesMap[state.uid] || { primary: null, primary2: null, admin: null, dev: null };
    var known = {};
    [m.primary, m.primary2].forEach(function (x) { if (x && x.titleId) known[x.titleId] = x; });
    if (extra && extra.titleId) known[extra.titleId] = extra;
    var slots = [];
    (ids || []).forEach(function (id) { if (known[id]) slots.push(known[id]); });
    m.primary  = slots[0] || null;
    m.primary2 = slots[1] || null;
    state.titlesMap[state.uid] = m;
  }

  // 给头像元素套上称号边框（环 / 发光 / 加粗环 / 开发者专属框）
  // 优先级：开发者专属框 > 管理员（强制佩戴）> 自选称号
  function applyTitleFrame(av, uid) {
    if (!av) return;
    av.style.boxShadow = '';
    av.style.border = '';
    if (av.classList) { av.classList.remove('dev-frame'); av.classList.remove('avatar-admin'); }
    var list = titleSlots(uid);
    if (!list.length) return;
    var t = list[0];
    var c = t.frameColor || '#ffd700';
    if (t.frameStyle === 'dev') {
      // 开发者专属：内白圈 + 红橙黄绿青蓝紫 7 色环（每色 1px 细环）+ 外圈光晕
      av.style.boxShadow = '0 0 0 1px #ffffff, 0 0 0 2px #ff3b30, 0 0 0 3px #ff9500, 0 0 0 4px #ffcc00, 0 0 0 5px #34c759, 0 0 0 6px #00c7be, 0 0 0 7px #007aff, 0 0 0 8px #af52de, 0 0 5px 0 rgba(175,82,222,.45)';
      if (av.classList) av.classList.add('dev-frame');
    }
    else if (t.frameStyle === 'solid') av.style.boxShadow = '0 0 0 4px ' + c;
    else if (t.frameStyle === 'glow')  av.style.boxShadow = '0 0 10px 3px ' + c;
    else                               av.style.boxShadow = '0 0 0 3px ' + c; // ring
    // 管理员头像框加「管理员」字样角标
    var m = state.titlesMap && state.titlesMap[uid];
    if (m && m.admin && av.classList) av.classList.add('avatar-admin');
    // tooltip 合并全部称号名
    var names = list.map(function (x) { return x.titleName; });
    if (names.length) av.title = names.join(' · ');
  }

  // 在名字容器后追加称号小徽标（开发者/管理员强制佩戴 + 自选，去重）
  function addTitleBadge(container, uid) {
    if (!container) return;
    // 老 WebView 不支持 ChildNode.remove()，统一用 removeChild
    var olds = container.querySelectorAll('.title-badge');
    for (var i = olds.length - 1; i >= 0; i--) {
      if (olds[i].parentNode) olds[i].parentNode.removeChild(olds[i]);
    }
    titleSlots(uid).forEach(function (t) {
      var isDev = t.frameStyle === 'dev';
      var b = el('span', 'title-badge' + (isDev ? ' badge-dev' : ''), t.titleName);
      // 开发者徽标用 CSS 渐变（专属），其余用称号自身颜色
      if (!isDev) b.style.background = t.frameColor || '#ffd700';
      container.appendChild(b);
    });
  }

  // 给侧边栏“我”的头像与名字加上展示称号
  function applySelfTitle() {
    var av = $('me-avatar');
    if (av) applyTitleFrame(av, state.uid);
    var nm = $('me-name');
    if (nm) addTitleBadge(nm, state.uid);
  }

  // 新称号红点：用 localStorage 记录该账号已看过的称号 id，与当前拥有的对比
  function seenTitlesKey() { return 'chatapp_seen_titles_' + (state.uid || ''); }
  function loadSeenTitles() {
    try { return JSON.parse(localStorage.getItem(seenTitlesKey()) || '[]'); } catch (e) { return []; }
  }
  function saveSeenTitles(arr) {
    try { localStorage.setItem(seenTitlesKey(), JSON.stringify(arr || [])); } catch (e) {}
  }
  function updateTitleBadge() {
    var badge = $('settings-badge');
    if (!badge) return;
    var ids = state.myTitles || [];
    var seen = loadSeenTitles();
    var hasNew = ids.some(function (id) { return seen.indexOf(id) < 0; });
    badge.hidden = !hasNew;
  }

  // 个人设置：列出当前用户已拥有的称号，并支持切换佩戴
  function loadMyTitles() {
    var box = $('my-titles-list');
    var empty = $('my-titles-empty');
    if (!box) return;
    box.innerHTML = '<div class="title-loading">加载中…</div>';
    if (empty) empty.hidden = true;
    sb.from('user_titles')
      .select('title_id, source, granted_at, titles(id,name,description,frame_color,frame_style)')
      .eq('user_id', state.uid)
      .order('granted_at', { ascending: false })
      .then(function (r) {
        if (r.error) { box.innerHTML = '<div class="title-loading">称号加载失败</div>'; return; }
        var rows = (r.data || [])
          .map(function (u) { return { t: u.titles, granted_at: u.granted_at, source: u.source }; })
          .filter(function (x) { return x.t; });
        var wornIds = wornTitleIds();
        // 先从本次结果里定位强制称号的真实 id（不依赖 refreshAdminStatus 是否已跑完）
        rows.forEach(function (x) {
          var nn = normTitleName(x.t && x.t.name);
          if (nn === '管理员') state.adminTitleId = x.t.id;
          if (isDevTitleName(nn)) state.devTitleId = x.t.id;   // v289：含「次级开发者」
        });
        box.innerHTML = '';
        if (!rows.length) {
          if (empty) empty.hidden = false;
          state.myTitles = [];
          updateTitleBadge();
          return;
        }
        // 名额提示：自选称号 n / 2
        box.appendChild(el('div', 'title-quota',
          '自选称号 ' + wornIds.length + ' / ' + MAX_CUSTOM_TITLES +
          '（管理员 / 开发者为强制展示，不占名额）'));
        rows.forEach(function (x) {
          var t = x.t;
          var n = normTitleName(t.name);
          var isDevTitle = isDevTitleName(n) || (t.id && t.id === state.devTitleId); // 开发者/次级开发者：专属头像框
          var forced = isForcedTitleRow(t);         // 开发者 / 管理员：强制佩戴，不可取消
          var worn = forced ? true : (wornIds.indexOf(t.id) >= 0);
          var card = el('div', 'title-card' + (worn ? ' worn' : ''));
          // 边框预览
          var prev = el('div', 'title-prev' + (isDevTitle ? ' dev-frame' : ''));
          prev.style.background = '#fff';
          if (isDevTitle) {
            // 开发者预览：7 色细环（每色 1px）+ 微光晕
            prev.style.boxShadow = '0 0 0 2px #ffffff, 0 0 0 3px #ff3b30, 0 0 0 4px #ff9500, 0 0 0 5px #ffcc00, 0 0 0 6px #34c759, 0 0 0 7px #00c7be, 0 0 0 8px #007aff, 0 0 0 9px #af52de, 0 0 8px 1px rgba(175,82,222,.45)';
          } else {
            prev.style.boxShadow = (t.frame_style === 'solid' ? '0 0 0 4px ' :
                                    t.frame_style === 'glow' ? '0 0 10px 3px ' : '0 0 0 3px ') + (t.frame_color || '#ffd700');
          }
          card.appendChild(prev);
          var info = el('div', 'title-info');
          info.appendChild(el('div', 'title-name', t.name));
          if (t.description) info.appendChild(el('div', 'title-desc', t.description));
          // 获得时间与来源
          var meta = el('div', 'title-meta');
          meta.appendChild(el('span', 'title-time', '获得于 ' + fmtDateTime(x.granted_at)));
          meta.appendChild(el('span', 'title-src', x.source === 'auto' ? '自动获得' : '手动授予'));
          info.appendChild(meta);
          card.appendChild(info);
          if (forced && isDevTitle) {
            // 开发者：可隐藏（仅影响展示，权限不变）
            var hidden = !!state.hideDevTitle;
            card.appendChild(el('span', 'title-forced' + (hidden ? ' title-hidden-tag' : ''),
                                hidden ? '已隐藏' : '强制佩戴'));
            var hb = el('button', 'btn-mini title-hidebtn' + (hidden ? '' : ' btn-outline'),
                        hidden ? '取消隐藏' : '隐藏');
            hb.type = 'button';
            hb.onclick = function () { toggleHideDevTitle(!state.hideDevTitle); };
            card.appendChild(hb);
            // 已隐藏时把预览框变淡，明确告知“当前不会展示”
            if (hidden) {
              prev.style.opacity = '0.4';
              prev.title = '已隐藏，不会在头像/聊天中展示';
            }
          } else if (forced) {
            // 管理员：强制佩戴，不可取消、不可隐藏
            var fsp = el('span', 'title-forced', '强制佩戴');
            fsp.title = '管理员称号不可隐藏';
            card.appendChild(fsp);
          } else {
            var full = !worn && wornIds.length >= MAX_CUSTOM_TITLES;
            var btn = el('button', 'btn-mini' + (worn ? ' btn-outline' : '') + (full ? ' title-btn-full' : ''),
                         worn ? '取消佩戴' : '佩戴');
            btn.type = 'button';
            if (full) btn.title = '已佩戴 ' + MAX_CUSTOM_TITLES + ' 个自选称号，请先取消一个';
            btn.onclick = function () { toggleWearTitle(t, worn); };
            card.appendChild(btn);
          }
          box.appendChild(card);
        });
        // 记录当前拥有的称号 id，并刷新「新称号」红点
        state.myTitles = rows.map(function (x) { return x.t.id; });
        // 首次加载该账号称号时，把已有称号标记为已看，避免存量称号误报「新称号」
        if (localStorage.getItem(seenTitlesKey()) === null) {
          saveSeenTitles(state.myTitles);
        }
        // 打开设置时加载，则视为已查看，清空红点
        if ($('settings-modal') && $('settings-modal').classList.contains('open') && !state.forceChangePwd) {
          saveSeenTitles(state.myTitles);
        }
        updateTitleBadge();
        refreshAdminStatus();
      })
      .catch(function () { box.innerHTML = '<div class="title-loading">称号加载失败</div>'; });
  }

  // 佩戴 / 取消佩戴自选称号（最多同时 2 个），成功后立即刷新头像框
  function toggleWearTitle(t, worn) {
    if (!t || !t.id) return;
    // 强制称号不可手动佩戴/取消；若 UI 因名称空格等意外出现按钮，也在这里拦截
    if (isForcedTitleRow(t)) {
      toast('「' + t.name + '」为强制称号，已自动展示，无需手动佩戴');
      return;
    }
    var ids = wornTitleIds();
    var next = [];
    if (worn) {
      ids.forEach(function (id) { if (id !== t.id) next.push(id); });
    } else {
      if (ids.indexOf(t.id) >= 0) return;              // 已佩戴，无需重复
      if (ids.length >= MAX_CUSTOM_TITLES) {
        toast('最多同时佩戴 ' + MAX_CUSTOM_TITLES + ' 个自选称号，请先取消一个');
        return;
      }
      next = ids.concat([t.id]);
    }
    // 成功后就地更新自选槽位（保留强制佩戴的 开发者/管理员 称号）并重绘
    function done(ids) {
      applyWornTitles(ids, {
        titleId: t.id,
        titleName: t.name,
        frameColor: t.frame_color || '#ffd700',
        frameStyle: t.frame_style || 'ring'
      });
      toast(worn ? '已取消佩戴：' + t.name : '已佩戴称号：' + t.name);
      applySelfTitle();
      if (typeof renderConversations === 'function') renderConversations();
      loadMyTitles();
    }

    sb.rpc('set_my_titles', { p_ids: next })
      .then(function (r) {
        if (r.error) throw r.error;
        done(next);
      })
      .catch(function (e) {
        var code = (e && e.message) || '';
        // 后端还没执行 20260804_dual_custom_titles.sql：回退到单称号旧接口，功能不中断
        if (code.indexOf('set_my_titles') >= 0 || (e && e.code === 'PGRST202')) {
          var one = worn ? null : t.id;
          sb.rpc('set_my_title', { p_title_id: one })
            .then(function (r2) {
              if (r2.error) throw r2.error;
              done(one ? [one] : []);
              toast('提示：数据库还未启用双称号，本次只佩戴了 1 个');
            })
            .catch(function () { toast('操作失败：请先在 Supabase 执行 20260804_dual_custom_titles.sql'); });
          return;
        }
        var msg = code === 'NOT_OWNED'    ? '你尚未拥有该称号'
                : code === 'SLOT_FULL'    ? '最多同时佩戴 ' + MAX_CUSTOM_TITLES + ' 个自选称号'
                : code === 'FORCED_TITLE' ? '强制称号已自动展示，无需手动佩戴'
                : friendlyError(e);
        toast('操作失败：' + msg);
      });
  }

  function loadDeviceSessions() {
    var box = $('device-list');
    if (!box) return;
    box.innerHTML = '<li class="list-section">加载中…</li>';
    sb.from('device_sessions').select('id,token,device_name,created_at,last_seen')
      .eq('user_id', state.uid).order('last_seen', { ascending: false })
      .then(function (r) {
        if (r.error) { box.innerHTML = '<li class="list-section">设备列表加载失败</li>'; return; }
        var rows = r.data || [];
        if (!rows.length) { box.innerHTML = '<li class="list-section">暂无设备记录</li>'; return; }
        box.innerHTML = '';
        rows.forEach(function (d) {
          var li = el('li', 'device-item');
          var isMe = d.token === state.deviceToken;
          var info = el('div', 'device-info');
          info.appendChild(el('div', 'device-name',
            (isMe ? '📱 ' : '') + d.device_name + (isMe ? '（本机）' : '')));
          info.appendChild(el('div', 'device-meta',
            '登录 ' + fmtDateTime(d.created_at) + ' · 活跃 ' + fmtDateTime(d.last_seen)));
          li.appendChild(info);
          if (!isMe) {
            var btn = el('button', 'del-btn', '注销');
            btn.type = 'button';
            btn.onclick = function () { kickDevice(d.token, li); };
            li.appendChild(btn);
          }
          box.appendChild(li);
        });
      })
      .catch(function () { box.innerHTML = '<li class="list-section">设备列表加载失败</li>'; });
  }

  // 注销单台设备：优先用 security definer RPC 绕开可能的 RLS 缺失；
  // 若该函数不存在（用户没跑迁移 SQL），退回「直删」——device_sessions 的
  // ds_delete 策略允许删除 user_id = 自己的行（含名下其他设备），通常可直接成功。
  function kickDevice(token, li) {
    sb.rpc('kick_device', { p_token: token })
      .then(function (r) {
        if (r.error) throw r.error;
        finishKick(token, li);
      })
      .catch(function () {
        sb.from('device_sessions').delete().eq('token', token)
          .then(function (d) {
            if (d.error) { toast(friendlyError(d.error)); return; }
            finishKick(token, li);
          })
          .catch(function (e) { toast(friendlyError(e)); });
      });
  }

  function finishKick(token, li) {
    toast('已注销该设备');
    // 实时广播：让目标设备秒级下线（心跳作为兜底）
    broadcastKick({ token: token });
    domRemove(li);
  }

  function logoutOtherDevices() {
    if (!state.deviceToken) return;
    sb.rpc('logout_other_devices', { p_keep_token: state.deviceToken })
      .then(function (r) {
        if (r.error) throw r.error;
        finishLogoutOthers();
      })
      .catch(function () {
        sb.from('device_sessions').delete().eq('user_id', state.uid).neq('token', state.deviceToken)
          .then(function (d) {
            if (d.error) { toast(friendlyError(d.error)); return; }
            finishLogoutOthers();
          })
          .catch(function (e) { toast(friendlyError(e)); });
      });
  }

  function finishLogoutOthers() {
    toast('已登出其他所有设备');
    // 实时广播：让其他设备秒级下线（心跳作为兜底）
    broadcastKick({ exceptToken: state.deviceToken });
    loadDeviceSessions();
  }

  // ------------------------------------------------------------
  // Realtime 即时踢人：订阅 kick-{uid} 广播频道，收到针对本机的注销
  // 信号立即下线，避免等 30s 心跳轮询。心跳仍作为最终兜底。
  // ------------------------------------------------------------
  function setupKickChannel() {
    if (!state.uid) return;
    try {
      if (state.kickChannel) { sb.removeChannel(state.kickChannel); state.kickChannel = null; }
      state.kickChannel = sb.channel('kick-' + state.uid, {
        config: { broadcast: { self: false } }
      })
      .on('broadcast', { event: 'kick' }, function (payload) {
        var p = payload && payload.payload;
        if (!p) return;
        // 单台注销：payload.token 命中本机设备令牌
        if (p.token && p.token === state.deviceToken) {
          forceLogoutByRemote('你的账号已在其他设备被注销');
          return;
        }
        // 登出其他所有设备：排除本机令牌之外的全部下线
        if (p.exceptToken !== undefined && p.exceptToken !== state.deviceToken) {
          forceLogoutByRemote('你的账号已在其他设备被注销');
        }
      })
      .subscribe();
    } catch (e) {
      // Realtime 不可用（如项目未开启广播）时静默降级，仍靠心跳兜底
      state.kickChannel = null;
    }
  }

  function broadcastKick(payload) {
    if (!state.kickChannel) return;
    try {
      state.kickChannel.send({ type: 'broadcast', event: 'kick', payload: payload });
    } catch (e) {}
  }

  // ---------- 在线状态实时广播（好友上线/心跳即点亮，正常退出即变灰） ----------
  function setupPresenceChannel() {
    if (!state.uid) return;
    try {
      if (state.presenceChannel) { sb.removeChannel(state.presenceChannel); state.presenceChannel = null; }
      state.presenceChannel = sb.channel('online-presence', {
        config: { broadcast: { self: false } }
      })
      .on('broadcast', { event: 'tick' }, function (payload) {
        var p = payload && payload.payload;
        if (!p || !p.uid || p.uid === state.uid) return;
        // 处理好友，以及当前所在群聊的成员
        var isFriend = state.friends.some(function (f) { return f.id === p.uid; });
        var inGroup = !!(state.active && state.active.type === 'group' &&
                         state.active.memberIds && state.active.memberIds.indexOf(p.uid) >= 0);
        if (!isFriend && !inGroup) return;
        if (p.offline) {
          delete state.lastActive[p.uid];
        } else {
          state.lastActive[p.uid] = p.ts ? new Date(p.ts).toISOString() : new Date().toISOString();
        }
        refreshListOnlineDots();          // v309：presence tick 只更新在线圆点，不整表重渲染
        if (state.active && state.active.type === 'friend' && state.active.id === p.uid) updatePeerOnline();
        if (inGroup) updateMemberOnlineDots(state.active);
      })
      .subscribe(function (status) {
        if (status === 'SUBSCRIBED') broadcastPresence(); // 上线即广播一次，让好友秒级看到我
      });
    } catch (e) {
      // Realtime 不可用时静默降级，仍靠轮询兜底
      state.presenceChannel = null;
    }
  }

  function broadcastPresence() {
    if (!state.presenceChannel || !state.uid) return;
    try {
      state.presenceChannel.send({ type: 'broadcast', event: 'tick', payload: { uid: state.uid, ts: Date.now() } });
    } catch (e) {}
  }

  function broadcastOffline() {
    if (!state.presenceChannel || !state.uid) return;
    try {
      state.presenceChannel.send({ type: 'broadcast', event: 'tick', payload: { uid: state.uid, offline: true } });
    } catch (e) {}
  }

  // 被远端注销后的统一本地下线：清本机会话 + 清该账号登录痕迹，不影响其他设备
  function forceLogoutByRemote(reason) {
    if (state.kickChannel) { try { sb.removeChannel(state.kickChannel); } catch (e) {} state.kickChannel = null; }
    if (state.heartbeat) { clearInterval(state.heartbeat); state.heartbeat = null; }
    clearCurrentAccountLocal();
    toast(reason || '你的账号已在其他设备被注销');
    // 仅清本机会话，避免误伤其他设备
    sb.auth.signOut({ scope: 'local' })
      .then(function () { teardown(); initLoginRemembered(); })
      .catch(function () { teardown(); initLoginRemembered(); });
  }

  /* ============================================================
   *  登录 / 注册
   * ============================================================ */
  var tabs = document.querySelectorAll('.tab');
  for (var i = 0; i < tabs.length; i++) {
    tabs[i].addEventListener('click', function () {
      for (var j = 0; j < tabs.length; j++) tabs[j].classList.remove('is-active');
      this.classList.add('is-active');
      var isLogin = this.dataset.tab === 'login';
      $('login-form').hidden = !isLogin;
      $('register-form').hidden = isLogin;
      $('login-error').hidden = true;
      $('reg-error').hidden = true;
    });
  }

  function showErr(id, msg) {
    var e = $(id);
    e.textContent = msg;
    e.hidden = false;
  }

  $('login-form').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var phone = $('login-phone').value.trim();
    var pwd = $('login-password').value;
    $('login-error').hidden = true;

    if (!PHONE_RE.test(phone)) return showErr('login-error', '请输入正确的 11 位手机号');
    if (pwd.length < 6) return showErr('login-error', '密码至少 6 位');

    var btn = $('login-submit');
    btn.disabled = true; btn.textContent = '登录中…';
    sb.auth.signInWithPassword({ email: emailFor(phone), password: pwd })
      .then(function (r) {
        if (r.error) throw r.error;
        rememberAccount(phone); // 记住本次登录的账号，下次在列表中点选
      })
    .catch(function (e) { showErr('login-error', friendlyError(e)); })
    .then(function () { btn.disabled = false; btn.textContent = '登录'; });
  });

  // 登录页账号列表：点击委托（选中填号 / 删除账号 / 使用其他账号）
  $('account-list').addEventListener('click', onAccountListClick);

  /* ============================================================
   *  账号找回（社交关系找回）
   * ============================================================ */
  function openRecovery() {
    resetRecovery();
    showModal('recovery-modal');
    $('rec-phone').focus();
  }

  function resetRecovery() {
    state.recPhone = '';
    state.recCode = '';
    $('rec-phone').value = '';
    $('rec-code-input').value = '';
    $('rec-error').hidden = true;
    $('rec-step1').hidden = false;
    $('rec-step2').hidden = true;
  }

  function genRecoveryCode() {
    var phone = $('rec-phone').value.trim();
    $('rec-error').hidden = true;
    if (!PHONE_RE.test(phone)) return showErr('rec-error', '请输入正确的 11 位手机号');
    // 客户端生成随机 6 位验证码
    var code = String(Math.floor(100000 + Math.random() * 900000));
    var btn = $('rec-gen-btn');
    btn.disabled = true; btn.textContent = '生成中…';
    sb.rpc('create_recovery_code', { p_phone: phone, p_code: code })
      .then(function (r) {
        if (r.error) throw r.error;
        if (!r.data) throw new Error('NO_PHONE');
        state.recPhone = phone;
        state.recCode = code;
        $('rec-code-display').textContent = code;
        $('rec-step1').hidden = true;
        $('rec-step2').hidden = false;
      })
      .catch(function (e) {
        if ((e && e.message) === 'NO_PHONE') showErr('rec-error', '该手机号未注册');
        else showErr('rec-error', friendlyError(e));
      })
      .then(function () { btn.disabled = false; btn.textContent = '生成验证码'; });
  }

  function verifyRecovery() {
    var phone = state.recPhone;
    var code = $('rec-code-input').value.trim();
    $('rec-error').hidden = true;
    if (!code) return showErr('rec-error', '请输入好友发给你的验证码');
    var btn = $('rec-verify-btn');
    btn.disabled = true; btn.textContent = '验证中…';
    sb.rpc('recover_account', { p_phone: phone, p_code: code })
      .then(function (r) {
        if (r.error) throw r.error;
        var tmp = r.data;
        if (!tmp) throw new Error('RECOVERY_FAIL');
        // 标记强制改密码；登录成功后 onAuthStateChange→start 完成时会自动打开设置
        state.forceChangePwd = true;
        return sb.auth.signInWithPassword({ email: emailFor(phone), password: tmp });
      })
      .then(function (r) {
        if (r.error) throw r.error;
        hideModal('recovery-modal');
        toast('验证成功，请立即修改密码');
      })
      .catch(function (e) {
        if ((e && e.message) === 'RECOVERY_FAIL') {
          showErr('rec-error', '验证未通过：需至少 2 位好友发送该验证码，且验证码未过期/未使用');
        } else {
          showErr('rec-error', friendlyError(e));
        }
        state.forceChangePwd = false;
      })
      .then(function () { btn.disabled = false; btn.textContent = '验证并登录'; });
  }

  $('recovery-btn').addEventListener('click', openRecovery);
  $('recovery-close').addEventListener('click', function () {
    if (state.forceChangePwd) { toast('请先完成账号找回并修改密码'); return; }
    hideModal('recovery-modal');
  });
  $('rec-gen-btn').addEventListener('click', genRecoveryCode);
  $('rec-verify-btn').addEventListener('click', verifyRecovery);
  $('rec-reset-btn').addEventListener('click', resetRecovery);
  $('recovery-modal').addEventListener('click', function (e) {
    if (e.target === this && !state.forceChangePwd) hideModal('recovery-modal');
  });

  $('register-form').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var phone = $('reg-phone').value.trim();
    var nick = $('reg-nickname').value.trim();
    var pwd = $('reg-password').value;
    $('reg-error').hidden = true;

    if (!PHONE_RE.test(phone)) return showErr('reg-error', '请输入正确的 11 位手机号');
    // v290：号段未分配 = 该号在运营商不存在，直接拦截注册
    var carrier = phoneCarrierName(phone);
    if (!carrier) return showErr('reg-error', '该手机号号段不存在，请填写已在运营商注册的真实手机号');
    if (!nick) return showErr('reg-error', '请填写昵称');
    if (pwd.length < 6) return showErr('reg-error', '密码至少 6 位');

    var btn = $('reg-submit');
    btn.disabled = true; btn.textContent = '注册中…';
    sb.auth.signUp({
      email: emailFor(phone),
      password: pwd,
      options: { data: { phone: phone, nickname: nick } }
    })
      .then(function (r) {
        if (r.error) throw r.error;
        if (!r.data.session) {
          throw new Error('注册成功但未自动登录。请到 Supabase 后台 Authentication → Providers → Email，关闭 "Confirm email" 后重新注册。');
        }
        rememberAccount(phone); // 注册并登录成功后同样记住账号
      })
      .catch(function (e) { showErr('reg-error', friendlyError(e)); })
      .then(function () { btn.disabled = false; btn.textContent = '注册并登录'; });
  });

  // 注册时手机号实时校验：边输入边提示格式是否有效（避免点提交才被发现）
  var regPhone = $('reg-phone');
  var regPhoneStatus = $('reg-phone-status');
  if (regPhone && regPhoneStatus) {
    regPhone.addEventListener('input', function () {
      var v = (regPhone.value || '').trim();
      if (!v) { regPhoneStatus.hidden = true; regPhoneStatus.textContent = ''; return; }
      // v290：格式 + 运营商号段双重校验，实时提示归属地运营商
      var cv = phoneCarrierName(v);
      if (PHONE_RE.test(v) && cv) {
        regPhoneStatus.hidden = false;
        regPhoneStatus.textContent = '✓ ' + cv + '（号段有效）';
        regPhoneStatus.style.color = '#16a34a';
      } else if (v.length >= 11) {
        regPhoneStatus.hidden = false;
        regPhoneStatus.textContent = PHONE_RE.test(v)
          ? '该手机号号段不存在，请填写已在运营商注册的真实手机号'
          : '手机号格式不正确，请输入 11 位有效号码';
        regPhoneStatus.style.color = '#dc2626';
      } else {
        regPhoneStatus.hidden = true;
        regPhoneStatus.textContent = '';
      }
    });
    // 切换/离开时若格式无效且非空，给一次明确提示
    regPhone.addEventListener('blur', function () {
      var v = (regPhone.value || '').trim();
      var vb = (regPhone.value || '').trim();
      if (v && !PHONE_RE.test(v)) {
        regPhoneStatus.hidden = false;
        regPhoneStatus.textContent = '手机号格式不正确，请输入 11 位有效号码';
        regPhoneStatus.style.color = '#dc2626';
      } else if (v && !phoneCarrierName(vb)) {
        // v290：11 位但号段不存在
        regPhoneStatus.hidden = false;
        regPhoneStatus.textContent = '该手机号号段不存在，请填写已在运营商注册的真实手机号';
        regPhoneStatus.style.color = '#dc2626';
      }
    });
  }

  $('logout-btn').addEventListener('click', function () {
    // 退出前清理本机设备记录
    if (state.deviceToken) {
      // Supabase query builder 是 thenable 而非完整 Promise，必须先 .then() 再 .catch()
      sb.from('device_sessions').delete().eq('token', state.deviceToken)
        .then(function () {})
        .catch(function () {});
    }
    // 无论 signOut 成功还是失败（特殊设备/弱网可能 reject），
    // 都兜底强制切回登录页，避免“点了登出没反应”
    sb.auth.signOut({ scope: 'local' })
      .then(function () { teardown(); })
      .catch(function () { teardown(); });
  });

  /* ============================================================
   *  会话启动 / 结束
   * ============================================================ */
  sb.auth.onAuthStateChange(function (event, session) {
    if (session && session.user) {
      if (state.uid !== session.user.id) {
        state.uid = session.user.id;
        start(session);
      } else if (state.channel) {
        sb.realtime.setAuth(session.access_token);
      }
    } else {
      teardown();
    }
  });

  sb.auth.getSession().then(function (r) {
    removeBootLoader();
    if (r.data && r.data.session) {
      state.uid = r.data.session.user.id;
      start(r.data.session);
    } else {
      $('auth-view').hidden = false;
      initLoginRemembered(); // 预填上次登录的手机号
    }
  });

  function removeBootLoader() {
    var b = $('boot');
    if (b) { b.parentNode.removeChild(b); }
  }

  function teardown() {
    if (state.heartbeat) { clearInterval(state.heartbeat); state.heartbeat = null; }
    if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
    if (state.onlineTimer) { clearInterval(state.onlineTimer); state.onlineTimer = null; }
    if (state.wordLogUnreadTimer) { clearInterval(state.wordLogUnreadTimer); state.wordLogUnreadTimer = null; }
    if (state.channel) { sb.removeChannel(state.channel); state.channel = null; }
    if (state.kickChannel) { try { sb.removeChannel(state.kickChannel); } catch (e) {} state.kickChannel = null; }
    if (state.presenceChannel) {
      try { broadcastOffline(); } catch (e) {}
      try { sb.removeChannel(state.presenceChannel); } catch (e) {}
      state.presenceChannel = null;
    }
    state.uid = null; state.profile = null; state.friends = [];
    state.incoming = []; state.active = null; state.chatVisible = false; state.unread = {}; state.urlCache = loadSignCache();
    // v308：换账号时清空已读游标相关的本地缓存，避免上一个账号的 seenTs 误判新账号的消息
    state.seenTsByPeer = {}; state.leftSeenTs = {};
    $('app-view').hidden = true;
    $('auth-view').hidden = false;
    document.querySelector('.app-view').classList.remove('show-chat');
    $('chat-room').hidden = true;
    $('chat-empty').hidden = false;
  }

  /* v311：启动请求并发池 + 分层调度（针对「后端迁本机 → 走 cloudflared 隧道」的网络特征）
   *
   * 实测（同一批真实启动请求）：
   *   本机 8080   并发 4 / 8 / 16 → 0.1s / 0.0s / 0.0s   （后端完全不是瓶颈）
   *   经隧道      并发 4 / 8 / 16 → 3.0s / 3.0s / 92.3s  （16 路雪崩，出现 90s 超时）
   *   隧道单次 RTT ≈ 1.9~2.4s（cloudflared 边缘在境外 LAX，--region ap 因 DNS 被墙不可用）
   *
   * 原来 12 段串行 await ≈ 29s 才进主界面，看起来就是「登录成功但什么都不加载」；
   * 中途超时的请求拿到的是 cloudflared 自己的错误页（不带 CORS 头），控制台便报 CORS 错。
   * 这里改为：所有启动请求排队，最多 BOOT_CONCURRENCY 个同时在飞（避开雪崩区），
   * 并按「首屏关键 → 依赖好友/群 → 非关键后台」三层调度，让主界面尽早可用。
   * 附带好处：某一步失败不再中断后面所有加载（旧写法一个 throw 整条链断掉）。
   */
  var BOOT_CONCURRENCY = 6;
  var bootQ = [], bootActive = 0, bootFatal = null;

  function pumpBoot() {
    while (bootActive < BOOT_CONCURRENCY && bootQ.length) {
      var item = bootQ.shift();
      bootActive++;
      Promise.resolve()
        .then(item.fn)
        .catch(function (e) {
          try { console.warn('[start] ' + item.name + ' failed:', e && (e.message || e.code || e)); } catch (_) {}
          if (item.critical && !bootFatal) bootFatal = e;
        })
        .then(function () {
          bootActive--;
          pumpBoot();
          item.resolve();
        });
    }
  }

  // 排进启动池：fn 可以是同步函数或返回 Promise 的函数
  function boot(name, fn, critical) {
    return new Promise(function (resolve) {
      bootQ.push({ name: name, fn: fn, critical: critical, resolve: resolve });
      pumpBoot();
    });
  }

  function start(session) {
    $('auth-view').hidden = true;
    $('app-view').hidden = false;
    sb.realtime.setAuth(session.access_token);

    loadConvTs();   // 刷新网页后恢复「会话浮顶时间戳」，避免刚发消息置顶、刷新又回原位
    setupKickChannel();      // WebSocket 订阅，不走 HTTP，不占并发池
    setupPresenceChannel();
    bootFatal = null;

    // —— 第 1 层：首屏关键数据 ——
    Promise.all([
      boot('loadProfile', loadProfile, true),
      boot('loadRelations', loadRelations, true),
      boot('loadGroups', loadGroups, true),
      boot('loadGroupRemarks', loadGroupRemarks),
      boot('refreshAdminStatus', refreshAdminStatus),
      boot('loadMyTitles', loadMyTitles)      // 计算「新称号」红点（设置弹窗未开时不标记已读）
    ])
      .then(function () {
        // —— 第 2 层：依赖 state.friends（loadRelations）/ state.groups（loadGroups）——
        return Promise.all([
          boot('loadDisplayTitles', loadDisplayTitles),
          boot('convTsFallbackIfNeeded', convTsFallbackIfNeeded),   // RPC 不可用时补算会话浮顶时间
          boot('loadUnreadFromDb', loadUnreadFromDb)                // 登录即按 DB 计算离线/跨设备未读
        ]);
      })
      .then(function () {
        // 主界面此刻已可用 —— 先画称号框、起实时订阅，再慢慢补非关键数据
        try { applySelfTitle(); } catch (e) {}
        // 注意：不要写成 .then(subscribeRealtime).then(startPoll)
        // —— subscribeRealtime 没有 return，会返回 undefined，导致 .then(startPoll) 抛错、
        //    startPoll 永远不执行（一个坑过多次的 thenable 陷阱）。这里顺序调用即可。
        subscribeRealtime();
        startPoll();
        // 账号找回后：资料加载完即强制打开设置改密码
        if (state.forceChangePwd) openSettings();
        if (bootFatal) toast(friendlyError(bootFatal));

        // —— 第 3 层：非关键，后台慢慢补 ——
        return Promise.all([
          boot('registerDeviceSession', registerDeviceSession),
          boot('touch_login_streak', function () { return sb.rpc('touch_login_streak'); }),
          boot('refreshGmAdmin', refreshGmAdmin),          // “绝对管理员”uid，决定 GM 入口可见性
          boot('refreshOnline', refreshOnline),            // 在线点（Realtime 广播兜底校正）
          boot('refreshSquareDot', refreshSquareDot),      // v298 广场入口红点
          boot('refreshBonds', function () { return refreshBonds(true); }),  // v299 亲密关系
          boot('loadForbiddenWords', loadForbiddenWords),
          boot('loadMyDrafts', loadMyDrafts)               // 跨设备/退出网页后草稿仍在
        ]);
      })
      .then(function () {
        // 轮询定时器等启动请求跑完再起，避免定时请求与启动请求抢并发槽
        startHeartbeat();
        if (state.onlineTimer) clearInterval(state.onlineTimer);
        state.onlineTimer = setInterval(refreshOnline, 30000);   // v310：实时 presence 已推送，30s 兜底即可
        if (state.squareDotTimer) clearInterval(state.squareDotTimer);
        state.squareDotTimer = setInterval(refreshSquareDot, 60000);
        if (state.bondTimer) clearInterval(state.bondTimer);
        state.bondTimer = setInterval(function () { refreshBonds(false); }, 60000);
      });
  }

  function loadProfile() {
    return sb.from('profiles').select('id,phone,nickname,avatar_path,muted_until,hide_dev_title,hide_phone,user_number').eq('id', state.uid).maybeSingle()
      .then(function (r) {
        if (r.error) throw r.error;
        if (!r.data) {
          // 触发器未生效时的兜底：用注册时写入的元数据补建资料
          return sb.auth.getUser().then(function (u) {
            var m = (u.data && u.data.user && u.data.user.user_metadata) || {};
            return sb.from('profiles').insert({
              id: state.uid,
              phone: m.phone || '未知',
              nickname: m.nickname || '用户'
            }).select().single();
          }).then(function (r2) {
            if (r2.error) throw r2.error;
            return r2.data;
          });
        }
        return r.data;
      })
      .then(function (p) {
        state.profile = p;
        state.mutedUntil = p.muted_until || null;
        // 尽早把「隐藏开发者称号」开关读到内存，避免后续 refreshAdminStatus 先用旧值把徽标画出来
        state.hideDevTitle = !!p.hide_dev_title;
        state.hidePhone = !!p.hide_phone;
        state.profilesById[state.uid] = Object.assign(state.profilesById[state.uid] || {}, { user_number: p.user_number, hide_phone: p.hide_phone });
        $('me-name').textContent = p.nickname;
        $('me-phone').textContent = p.hide_phone ? '手机号已隐藏' : (p.phone || '');
        $('me-number').textContent = (p.user_number != null) ? ('编号 #' + p.user_number) : '未分配编号';
        // v322：自己的头像总是有效的（上传经魔数校验），绝不该被 badpath 长期拉黑。
        // 首屏并发下载偶发超时/抖动会误标 badpath，这里每次加载 profile 都解禁自己的头像。
        if (p.avatar_path) unmarkBadPath(p.avatar_path);
        setAvatar($('me-avatar'), { nickname: p.nickname, phone: p.phone, avatarPath: p.avatar_path });
      });
  }

  /* ============================================================
   *  好友关系
   * ============================================================ */
  function loadRelations() {
    return sb.from('friendships')
      .select('id,status,requester_id,addressee_id,created_at,requester_remark,addressee_remark,request_note,request_images,' +
              'pinned_by_requester,pinned_by_addressee,' +
              'requester:profiles!friendships_requester_id_fkey(id,phone,nickname,avatar_path,hide_phone,user_number),' +
              'addressee:profiles!friendships_addressee_id_fkey(id,phone,nickname,avatar_path,hide_phone,user_number)')
      .or('requester_id.eq.' + state.uid + ',addressee_id.eq.' + state.uid)
      .order('created_at', { ascending: false })
      .then(function (r) {
        if (r.error) throw r.error;
        var rows = r.data || [];
        var friends = [], incoming = [], outgoing = [];
        rows.forEach(function (row) {
          var iAmRequester = row.requester_id === state.uid;
          var other = iAmRequester ? row.addressee : row.requester;
          if (!other) return;
          if (row.status === 'accepted') {
            var myRemark = iAmRequester ? row.requester_remark : row.addressee_remark;
            var pinned = iAmRequester ? row.pinned_by_requester : row.pinned_by_addressee;
            friends.push({
              id: other.id,
              phone: other.phone,
              nickname: other.nickname,
              avatar: other.avatar_path,
              remark: myRemark,
              user_number: other.user_number,
              hide_phone: other.hide_phone,
              relId: row.id,
              iAmRequester: iAmRequester,
              pinned: !!pinned,
              type: 'friend'
            });
          } else if (row.status === 'pending' && !iAmRequester) {
            incoming.push({
              rowId: row.id,
              user: other,
              note: row.request_note || '',
              images: (row.request_images && Array.isArray(row.request_images)) ? row.request_images : []
            });
          } else if (iAmRequester && row.status !== 'accepted') {
            // 我发出的申请：被同意的不显示；等待中 / 被拒绝都显示
            outgoing.push({
              rowId: row.id,
              status: row.status,
              user: other,
              note: row.request_note || '',
              images: (row.request_images && Array.isArray(row.request_images)) ? row.request_images : []
            });
          }
        });
        // 置顶的好友排到最前；其余保持原有（创建时间倒序）顺序
        friends.sort(function (a, b) { return (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0); });
        state.friends = friends;
        state.incoming = incoming;
        state.outgoing = outgoing;
        friends.forEach(function (f) {
          state.profilesById[f.id] = { nickname: f.nickname, avatar_path: f.avatar, phone: f.phone, user_number: f.user_number, hide_phone: f.hide_phone };
        });
        // v303：本次新出现的好友（对方同意了我的申请 / 我同意了对方的申请）顶到会话列表最前
        trackNewConversations(friends.map(function (f) { return f.id; }), 'friends');
        renderFriends();
        renderRequests();
        updateFriendRequestBadge();
        if (state.frPageOpen) renderFriendRequestsPage();
        refreshOnline(); // 好友加载完后立即拉一次在线状态

        // 当前会话对象被删除好友时收起聊天窗
        // v288：仅限私聊！群聊 id 永远不在好友列表里，原逻辑会把打开中的群聊
        // 误判为「好友已删除」强行收起（发图/视频上传期间最易触发 → 表现为闪退）
        if (state.active && state.active.type !== 'group' &&
            !friends.some(function (f) { return f.id === state.active.id; })) {
          state.active = null;
          state.chatVisible = false;
          $('chat-room').hidden = true;
          $('chat-empty').hidden = false;
        }
      });
  }

  function renderRequests() {
    var sec = $('requests-section'), list = $('request-list');
    list.innerHTML = '';
    if (!state.incoming.length) { sec.hidden = true; return; }
    sec.hidden = false;
    $('requests-count').textContent = state.incoming.length;

    state.incoming.forEach(function (req) {
      var li = el('li');
      var av = el('div', 'avatar sm');
      setAvatar(av, { nickname: req.user.nickname, phone: req.user.phone, avatarPath: req.user.avatar_path });
      var info = el('div', 'info');
      info.appendChild(el('div', 'nm', req.user.nickname));
      info.appendChild(el('div', 'ph', maskPhone(req.user.phone)));
      // 好友申请信息：留言 + 图片（点击缩略图放大）
      if (req.note || (req.images && req.images.length)) {
        var nb = el('div', 'fr-note-box');
        if (req.note) nb.appendChild(el('div', 'fr-note-text', req.note));
        if (req.images && req.images.length) {
          var g = el('div', 'fr-note-imgs');
          req.images.forEach(function (p) {
            var im = el('img'); im.className = 'fr-note-thumb'; im.alt = '申请图片';
            im.onclick = (function (path) {
              return function (e) {
                e.stopPropagation();
                signedUrl(path).then(function (u) { if (u) openReportPreview(u, false); });
              };
            })(p);
            g.appendChild(im);
            signedUrl(p).then(function (u) { if (u) im.src = u; });
          });
          nb.appendChild(g);
        }
        info.appendChild(nb);
      }
      var ok = el('button', 'mini-ok', '同意');
      var no = el('button', 'mini-no', '拒绝');
      ok.onclick = function () { respond(req.rowId, 'accepted'); };
      no.onclick = function () { respond(req.rowId, 'rejected'); };
      li.appendChild(av); li.appendChild(info); li.appendChild(ok); li.appendChild(no);
      list.appendChild(li);
    });
  }

  function respond(rowId, status) {
    sb.from('friendships').update({ status: status, updated_at: new Date().toISOString() })
      .eq('id', rowId)
      .then(function (r) {
        if (r.error) throw r.error;
        toast(status === 'accepted' ? '已添加为好友' : '已拒绝');
        return loadRelations();
      })
      .catch(function (e) { toast(friendlyError(e)); });
  }

  function renderFriends() { renderConversations(); }

  /* ============================================================
   *  好友申请页面（收 / 发）
   * ============================================================ */
  function updateFriendRequestBadge() {
    var n = (state.incoming || []).length;
    paintBadge('fr-page-badge', n);
  }

  function openFriendRequestsPage() {
    state.frPageOpen = true;
    clearFrAddSearch();
    showModal('friend-requests-page');
    loadRelations().then(function () { renderFriendRequestsPage(); });
  }

  function closeFriendRequestsPage() {
    state.frPageOpen = false;
    hideModal('friend-requests-page');
  }

  // 在好友申请项里渲染留言 + 图片（点击缩略图放大）
  function appendRequestNote(info, req) {
    if (!req.note && !(req.images && req.images.length)) return;
    var nb = el('div', 'fr-note-box');
    if (req.note) nb.appendChild(el('div', 'fr-note-text', req.note));
    if (req.images && req.images.length) {
      var g = el('div', 'fr-note-imgs');
      req.images.forEach(function (p) {
        var im = el('img'); im.className = 'fr-note-thumb'; im.alt = '申请图片';
        im.onclick = (function (path) {
          return function (e) {
            e.stopPropagation();
            signedUrl(path).then(function (u) { if (u) openReportPreview(u, false); });
          };
        })(p);
        g.appendChild(im);
        signedUrl(p).then(function (u) { if (u) im.src = u; });
      });
      nb.appendChild(g);
    }
    info.appendChild(nb);
  }

  function buildRequestItem(req, isIncoming) {
    var li = el('li');
    var av = el('div', 'avatar sm');
    setAvatar(av, { nickname: req.user.nickname, phone: req.user.phone, avatarPath: req.user.avatar_path });
    var info = el('div', 'info');
    info.appendChild(el('div', 'nm', req.user.nickname || '(无昵称)'));
    info.appendChild(el('div', 'ph', maskPhone(req.user.phone)));
    appendRequestNote(info, req);
    li.appendChild(av); li.appendChild(info);

    if (isIncoming) {
      var ok = el('button', 'mini-ok', '同意');
      var no = el('button', 'mini-no', '拒绝');
      ok.onclick = function () { respond(req.rowId, 'accepted'); };
      no.onclick = function () { respond(req.rowId, 'rejected'); };
      li.appendChild(ok); li.appendChild(no);
    } else {
      // 我发出的：被同意不显示；等待中→撤回；被拒绝→重新发送
      if (req.status === 'pending') {
        var st = el('div', 'fr-status', '等待确认');
        var cancel = el('button', 'mini-no', '撤回');
        cancel.onclick = function () { cancelFriendRequest(req.rowId); };
        li.appendChild(st); li.appendChild(cancel);
      } else {
        var rej = el('div', 'fr-status', '对方已拒绝');
        var resend = el('button', 'mini-ok', '重新发送');
        resend.onclick = function () { closeFriendRequestsPage(); openFriendRequestModal(req.user, null); };
        li.appendChild(rej); li.appendChild(resend);
      }
    }
    return li;
  }

  function renderFriendRequestsPage() {
    var inList = $('fr-in-list'), outList = $('fr-out-list');
    if (!inList || !outList) return;
    inList.innerHTML = ''; outList.innerHTML = '';

    var inc = state.incoming || [];
    var inCount = $('fr-in-count');
    inCount.textContent = inc.length;
    inCount.classList.toggle('gray', inc.length === 0);
    if (!inc.length) {
      var e1 = el('li', 'fr-empty', '暂无收到的申请');
      inList.appendChild(e1);
    } else {
      inc.forEach(function (req) { inList.appendChild(buildRequestItem(req, true)); });
    }

    var out = state.outgoing || [];
    $('fr-out-count').textContent = out.length;
    var hasOut = false;
    if (!out.length) {
      var e2 = el('li', 'fr-empty', '暂无发出的申请');
      outList.appendChild(e2);
    } else {
      out.forEach(function (req) { outList.appendChild(buildRequestItem(req, false)); });
      hasOut = true;
    }

    // 撤回后 5 分钟内的「重新编辑」项
    var wd = (state.withdrawn || []).filter(function (e) { return e.expiresAt > Date.now(); });
    if (wd.length) {
      if (!hasOut) { outList.innerHTML = ''; }
      wd.forEach(function (entry) {
        var li = el('li');
        var av = el('div', 'avatar sm');
        setAvatar(av, { nickname: entry.user.nickname, phone: entry.user.phone, avatarPath: entry.user.avatar_path });
        var info = el('div', 'info');
        info.appendChild(el('div', 'nm', entry.user.nickname || '(无昵称)'));
        info.appendChild(el('div', 'ph', maskPhone(entry.user.phone)));
        li.appendChild(av); li.appendChild(info);
        var st = el('div', 'fr-status', '已撤回·可重新编辑');
        var edit = el('button', 'mini-ok', '重新编辑');
        edit.onclick = function () { reEditWithdrawn(entry); };
        li.appendChild(st); li.appendChild(edit);
        outList.appendChild(li);
      });
    }
    updateFriendRequestBadge();
  }

  function cancelFriendRequest(rowId) {
    var req = null;
    (state.outgoing || []).forEach(function (r) { if (r.rowId === rowId) req = r; });
    sb.from('friendships').delete().eq('id', rowId)
      .then(function (r) {
        if (r.error) throw r.error;
        // 撤回后保留 5 分钟，允许重新编辑（不落库，仅会话内有效）
        if (req) {
          state.withdrawn = state.withdrawn || [];
          var entry = {
            user: req.user,
            note: req.note || '',
            images: req.images || [],
            expiresAt: Date.now() + 5 * 60 * 1000
          };
          state.withdrawn.push(entry);
          setTimeout(function () {
            state.withdrawn = (state.withdrawn || []).filter(function (e) { return e !== entry; });
            if (state.frPageOpen) renderFriendRequestsPage();
          }, 5 * 60 * 1000);
        }
        toast('已撤回申请，5 分钟内可重新编辑');
        return loadRelations();
      })
      .catch(function (e) { toast(friendlyError(e)); });
  }

  // 撤回后在有效期内重新编辑：打开好友申请弹窗并预填留言与图片
  function reEditWithdrawn(entry) {
    state.withdrawn = (state.withdrawn || []).filter(function (e) { return e !== entry; });
    closeFriendRequestsPage();
    openFriendRequestModal(entry.user, null, { note: entry.note, images: entry.images });
  }

  // 统一会话列表：好友 + 群聊合并渲染到 #chat-list
  /* 会话列表项里的“草稿”预览（仅在有草稿时显示） */
  function appendDraftPreview(info, peerId, isGroup) {
    var d = state.drafts[draftKey(peerId, isGroup)];
    if (!d || !d.text) return;
    var prev = d.text.replace(/\s+/g, ' ').trim();
    if (prev.length > 18) prev = prev.slice(0, 18) + '…';
    info.appendChild(el('div', 'draft-prev', '草稿：' + prev));
  }

  // v310：列表数据签名——未变化则跳过整表重建，避免性能差设备反复销毁重建数百个 DOM 节点
  function draftLenOf(id, isGroup) {
    var d = state.drafts[draftKey(id, isGroup)];
    return d && d.text ? d.text.length : 0;
  }
  function convSignature() {
    var s = 'fr' + (state.friends ? state.friends.length : 0) + 'gr' + (state.groups ? state.groups.length : 0) + '|';
    (state.friends || []).forEach(function (f) {
      var bd = state.bondMap && state.bondMap[f.id];
      s += 'f' + f.id + ':' + (state.unread[f.id] || 0) + ':' + draftLenOf(f.id, false) + ':' +
           (f.pinned ? 1 : 0) + ':' + (state.convTs[f.id] || 0) + ':' + (f.avatar || '') + ':' +
           (f.remark || f.nickname || '') + ':' +
           (bd ? (bd.bond_type + ':' + (bd.intimacy || 0)) : '') + ':' +
           (state.profileTitleSig ? (state.profileTitleSig[f.id] || '') : '') + ';';
    });
    (state.groups || []).forEach(function (g) {
      s += 'g' + g.id + ':' + (state.unread[g.id] || 0) + ':' + draftLenOf(g.id, true) + ':' +
           (g.pinned ? 1 : 0) + ':' + (state.convTs[g.id] || 0) + ':' + (g.name || '') + ':' + (g.memberCount || 0) + ';';
    });
    return s;
  }

  function renderConversations() {
    var list = $('chat-list');
    if (!list) return;
    // v310：数据没变就跳过整表重建（直接 return，不碰 DOM）
    var sig = convSignature();
    if (sig === state._lastConvSig) return;
    state._lastConvSig = sig;
    list.innerHTML = '';

    var all = state.groups.concat(state.friends);
    var pinned = all.filter(function (x) { return x.pinned; });
    var normal = all.filter(function (x) { return !x.pinned; });
    sortByRecent(pinned);
    sortByRecent(normal);

    var emptyTip = $('chat-empty-tip');
    if (emptyTip) emptyTip.hidden = all.length > 0;

    if (pinned.length) {
      list.appendChild(el('li', 'list-section', '置顶'));
      pinned.forEach(function (x) { list.appendChild(makeConversationItem(x)); });
    }
    if (normal.length) {
      if (pinned.length) list.appendChild(el('li', 'list-section', '会话'));
      normal.forEach(function (x) { list.appendChild(makeConversationItem(x)); });
    }
  }

  function makeConversationItem(x) {
    return x.type === 'group' ? makeGroupItem(x) : makeFriendItem(x);
  }

  function makeGroupItem(g) {
    var li = el('li');
    li.dataset.uid = g.id;             // v309：同上（群行没有在线点，更新时会自动跳过）
    if (state.active && state.active.id === g.id) li.classList.add('is-active');
    var av = el('div', 'avatar sm');
    setGroupAvatar(av, g);
    var info = el('div', 'info');
    info.appendChild(el('div', 'nm', groupDisplayName(g)));
    info.appendChild(el('div', 'ph', g.memberCount + ' 位成员'));
    appendDraftPreview(info, g.id, true);
    li.appendChild(av); li.appendChild(info);

    var pin = el('button', 'pin-btn', g.pinned ? '已置顶' : '置顶');
    pin.type = 'button';
    if (g.pinned) pin.classList.add('pinned');
    pin.onclick = function (ev) { ev.stopPropagation(); ev.preventDefault(); toggleGroupPin(g); };
    li.appendChild(pin);

    var cnt = state.unread[g.id] || 0;
    if (cnt > 0) {
      var badge = el('div', 'badge', cnt > 99 ? '99+' : String(cnt));
      li.appendChild(badge);
    }
    li.onclick = function () { var gg = groupById(g.id); if (gg) openChat(gg); };
    return li;
  }

  // 按“会话浮顶时间戳 convTs”降序排序：有 ts 的（收到过新消息 / 向对方发过消息）排到最前，
  // 且彼此按时间先后——越晚的会话越靠前；没有 ts 的历史会话保持原相对顺序。
  function sortByRecent(arr) {
    arr.forEach(function (x, i) { x.__order = i; });   // 记录原始位置，保证无 ts 时顺序稳定
    arr.sort(function (a, b) {
      var ta = state.convTs[a.id] || 0;
      var tb = state.convTs[b.id] || 0;
      if (tb !== ta) return tb - ta;                    // 有 ts 的按时间倒序前置
      return (a.__order || 0) - (b.__order || 0);       // 无 ts 保持原始顺序
    });
  }

  // 会话浮顶时间戳：让「刚发消息的会话」在刷新网页后仍停在列表顶部。
  // 可靠性分层（避免只依赖 localStorage，WebView 里 localStorage 常被清空）：
  //   1) 底：本浏览器 localStorage（桌面 / 普通手机浏览器）
  //   2) 主：get_my_conv_last_times RPC 返回的真实最后消息时间（跨设备/换浏览器都稳）
  //   3) 兜底：RPC 不可用时直接从 messages 表算每个会话最后时间（无需新 SQL）
  // 三者按“取较大者”合并，本地 Date.now() 浮顶作为叠加层保留。
  function loadConvTs() {
    if (!state.uid) return;
    // 1) 先恢复本浏览器 localStorage
    try {
      var raw = localStorage.getItem('convTs:' + state.uid);
      if (raw) state.convTs = JSON.parse(raw) || {};
      else state.convTs = state.convTs || {};
    } catch (e) { state.convTs = state.convTs || {}; }

    var applyRows = function (rows) {
      (rows || []).forEach(function (row) {
        var pid = row.peer_id || row.peer;
        if (!pid || !row.last_ts) return;
        var ts = new Date(row.last_ts).getTime();
        if (!isNaN(ts) && ts > (state.convTs[pid] || 0)) state.convTs[pid] = ts;
      });
      if (state.friends && (state.friends.length || state.groups.length)) renderConversations();
    };

    if (sb && sb.rpc) {
      sb.rpc('get_my_conv_last_times')
        .then(function (r) {
          if (r.error || !r.data) throw new Error('conv-ts-rpc-unavailable');
          applyRows(r.data);
        })
        .catch(function () {
          // 2) RPC 不可用（SQL 未执行等）——标记并降级到直接查 messages
          state._needConvTsFallback = true;
          loadConvTsFromMessages();
        });
    } else {
      state._needConvTsFallback = true;
      loadConvTsFromMessages();
    }
  }

  // 兜底：不依赖 get_my_conv_last_times，直接从 messages 表取“我参与”的最近消息，
  // 在 JS 里算出每个会话（好友 = 对方 id / 群 = group_id）的最后时间，合并进 convTs。
  // 这样即便用户漏跑 SQL、或 WebView 清了 localStorage，刷新后列表仍能按真实活动置顶。
  function loadConvTsFromMessages() {
    if (!sb || !state.uid) return Promise.resolve();
    var dmQ = sb.from('messages')
      .select('sender_id,receiver_id,group_id,created_at')
      .or('sender_id.eq.' + state.uid + ',receiver_id.eq.' + state.uid)
      .order('created_at', { ascending: false })
      .limit(500);
    var gids = (state.groups || []).map(function (g) { return g.id; });
    var gpQ = gids.length
      ? sb.from('messages')
          .select('sender_id,receiver_id,group_id,created_at')
          .in('group_id', gids)
          .order('created_at', { ascending: false })
          .limit(500)
      : Promise.resolve({ data: [] });
    return Promise.all([dmQ, gpQ]).then(function (res) {
      (res[0].data || []).forEach(function (m) {
        if (m.group_id) return;
        if (m.recalled || m.hidden_forbidden) return;
        if (m.deleted_by && m.deleted_by.indexOf(state.uid) >= 0) return;
        var peer = (m.sender_id === state.uid) ? m.receiver_id : m.sender_id;
        if (!peer || !m.created_at) return;
        var ts = new Date(m.created_at).getTime();
        if (!isNaN(ts) && ts > (state.convTs[peer] || 0)) state.convTs[peer] = ts;
      });
      (res[1].data || []).forEach(function (m) {
        if (!m.group_id) return;
        if (m.recalled || m.hidden_forbidden) return;
        if (m.deleted_by && m.deleted_by.indexOf(state.uid) >= 0) return;
        if (!m.created_at) return;
        var ts = new Date(m.created_at).getTime();
        if (!isNaN(ts) && ts > (state.convTs[m.group_id] || 0)) state.convTs[m.group_id] = ts;
      });
      if (state.friends && (state.friends.length || state.groups.length)) renderConversations();
    }).catch(function () {});
  }

  // 加载完群聊后补跑一次兜底（此时 state.groups 才就绪，群聊最后时间才完整）
  function convTsFallbackIfNeeded() {
    if (state._needConvTsFallback) return loadConvTsFromMessages();
    return null;
  }
  function bumpConvTs(id) {
    if (!id) return;
    state.convTs[id] = Date.now();
    try { localStorage.setItem('convTs:' + state.uid, JSON.stringify(state.convTs)); } catch (e) {}
  }

  // v303：新增会话（新好友 / 新群聊）自动顶到会话列表最前。
  // 做法：给本次新出现的 id 打上 bumpConvTs，会话列表会按 convTs 倒序把它排到所在分组的最前。
  // 关键：第一次拉列表只建立基线**不置顶**，否则所有历史会话会集体跳位；
  // 之后真正新增的那一个才置顶。好友与群各自维护基线（两者先后拉取互不影响）。
  // key: 'friends' | 'groups'
  function trackNewConversations(ids, key) {
    if (state._convSeenUid !== state.uid) {                 // 换账号：清空基线
      state._convSeenUid = state.uid;
      state._convSeen_friends = {}; state._convSeenReady_friends = false;
      state._convSeen_groups = {};  state._convSeenReady_groups = false;
    }
    var seen = state['_convSeen_' + key] || (state['_convSeen_' + key] = {});
    var ready = !!state['_convSeenReady_' + key];
    var added = [];
    (ids || []).forEach(function (id) {
      if (!id) return;
      if (seen[id]) return;
      seen[id] = 1;
      if (ready) added.push(id);
    });
    state['_convSeenReady_' + key] = true;
    added.forEach(function (id) { bumpConvTs(id); });
    // 清理已不存在的会话（删好友 / 退群）：下次再加回来能重新置顶
    var alive = {};
    (ids || []).forEach(function (id) { if (id) alive[id] = 1; });
    Object.keys(seen).forEach(function (id) { if (!alive[id]) delete seen[id]; });
    return added.length;
  }

  // 把好友按“置顶 / 非置顶”分组渲染进容器；每组内未读优先。clickFn 为点击回调
  function renderGroupedFriends(container, friends, clickFn) {
    var pinned = friends.filter(function (f) { return f.pinned; });
    var normal  = friends.filter(function (f) { return !f.pinned; });
    sortByRecent(pinned);
    sortByRecent(normal);

    if (pinned.length) {
      container.appendChild(el('div', 'list-section', '置顶'));
      pinned.forEach(function (f) { container.appendChild(makeFriendRow(f, clickFn)); });
    }
    if (normal.length) {
      container.appendChild(el('div', 'list-section', pinned.length ? '非置顶' : '好友'));
      normal.forEach(function (f) { container.appendChild(makeFriendRow(f, clickFn)); });
    }
  }

  // 搜索结果用的行（带置顶/备注按钮与未读徽标），点击触发 clickFn
  function makeFriendRow(f, clickFn) {
    var row = el('div', 'row clickable');
    var av = el('div', 'avatar sm');
    setAvatar(av, { nickname: f.remark || f.nickname, phone: f.phone, avatarPath: f.avatar });
    var info = el('div', 'info');
    var nm = el('div', 'nm', displayName(f));
    info.appendChild(nm);
    info.appendChild(el('div', 'ph', (f.hide_phone ? '手机号已隐藏' : f.phone) + (f.remark ? ' · ' + f.nickname : '')));
    row.appendChild(av); row.appendChild(info);
    addOnlineDot(av, f.id);
    applyTitleFrame(av, f.id);
    addTitleBadge(nm, f.id);

    var pin = el('button', 'pin-btn', f.pinned ? '已置顶' : '置顶');
    pin.type = 'button';
    if (f.pinned) pin.classList.add('pinned');
    pin.onclick = function (ev) { ev.stopPropagation(); ev.preventDefault(); togglePin(f); };
    row.appendChild(pin);

    var cnt = parseInt(state.unread[f.id] || 0, 10) || 0;
    if (cnt > 0) {
      var badge = el('div', 'badge', cnt > 99 ? '99+' : String(cnt));
      badge.setAttribute('aria-label', '未读消息 ' + cnt + ' 条');
      row.appendChild(badge);
    }
    row.onclick = function () { clickFn(f); };
    return row;
  }

  // 搜索结果用的群聊行（带置顶按钮与未读徽标），点击触发 clickFn
  function makeGroupRow(g, clickFn) {
    var row = el('div', 'row clickable');
    var av = el('div', 'avatar sm');
    setGroupAvatar(av, g);
    var info = el('div', 'info');
    info.appendChild(el('div', 'nm', groupDisplayName(g) || '未命名群聊'));
    info.appendChild(el('div', 'ph', (g.memberCount || 0) + ' 位成员' + (g.iAmOwner ? ' · 我是群主' : '')));
    row.appendChild(av); row.appendChild(info);

    var pin = el('button', 'pin-btn', g.pinned ? '已置顶' : '置顶');
    pin.type = 'button';
    if (g.pinned) pin.classList.add('pinned');
    pin.onclick = function (ev) { ev.stopPropagation(); ev.preventDefault(); toggleGroupPin(g); };
    row.appendChild(pin);

    var cnt = parseInt(state.unread[g.id] || 0, 10) || 0;
    if (cnt > 0) {
      var badge = el('div', 'badge', cnt > 99 ? '99+' : String(cnt));
      badge.setAttribute('aria-label', '未读消息 ' + cnt + ' 条');
      row.appendChild(badge);
    }
    row.onclick = function () { clickFn(groupById(g.id) || g); };
    return row;
  }

  function makeFriendItem(f) {
    var li = el('li');
    li.dataset.uid = f.id;             // v309：供「只更新在线点」时定位行，避免整表重渲染
    if (state.active && state.active.id === f.id) li.classList.add('is-active');
    var av = el('div', 'avatar sm');
    setAvatar(av, { nickname: f.remark || f.nickname, phone: f.phone, avatarPath: f.avatar });
    var info = el('div', 'info');
    var nm = el('div', 'nm', displayName(f));
    info.appendChild(nm);
    info.appendChild(el('div', 'ph', (f.hide_phone ? '手机号已隐藏' : f.phone) + (f.remark ? ' · ' + f.nickname : '')));
    // v299：亲密关系徽标（仅绑定双方可见，数据来自 bond_my_bonds RPC）
    var bd = state.bondMap[f.id];
    if (bd) {
      var bl = el('div', 'bond-line');
      var bt = el('span', 'bond-tag');
      bt.style.color = bd.color || '#e0245e';
      bt.style.borderColor = bd.color || '#e0245e';
      bt.textContent = (bd.icon || '💞') + ' ' + bd.bond_type;
      bl.appendChild(bt);
      bl.appendChild(el('span', 'bond-intimacy', '亲密度 ' + (bd.intimacy || 0)));
      info.appendChild(bl);
    }
    appendDraftPreview(info, f.id, false);
    li.appendChild(av); li.appendChild(info);
    addOnlineDot(av, f.id);
    applyTitleFrame(av, f.id);
    addTitleBadge(nm, f.id);

    var pin = el('button', 'pin-btn', f.pinned ? '已置顶' : '置顶');
    pin.type = 'button';
    if (f.pinned) pin.classList.add('pinned');
    pin.onclick = function (ev) { ev.stopPropagation(); ev.preventDefault(); togglePin(f); };
    li.appendChild(pin);

    var cnt = parseInt(state.unread[f.id] || 0, 10) || 0;
    if (cnt > 0) {
      var badge = el('div', 'badge', cnt > 99 ? '99+' : String(cnt));
      badge.setAttribute('aria-label', '未读消息 ' + cnt + ' 条');
      li.appendChild(badge);
    }
    li.onclick = function () { openChat(f); };
    return li;
  }

  function togglePin(f) {
    var col = f.iAmRequester ? 'pinned_by_requester' : 'pinned_by_addressee';
    var next = !f.pinned;
    var upd = {}; upd[col] = next;
    sb.from('friendships').update(upd).eq('id', f.relId)
      .then(function (r) {
        if (r.error) throw r.error;
        f.pinned = next;
        if (state.active && state.active.id === f.id) state.active.pinned = next;
        renderFriends();
      })
      .catch(function (e) { toast(friendlyError(e)); });
  }

  function makeResultRow(user) {
    var row = el('div', 'row');
    var av = el('div', 'avatar sm');
    var remark = user.remark || '';
    setAvatar(av, { nickname: remark || user.nickname, phone: user.phone, avatarPath: user.avatar_path });
    var info = el('div', 'info');
    info.appendChild(el('div', 'nm', displayName(user)));
    info.appendChild(el('div', 'ph', (user.hide_phone ? '手机号已隐藏' : user.phone) + (remark ? ' · ' + user.nickname : '')));
    row.appendChild(av); row.appendChild(info);
    return row;
  }

  function onUnifiedSearch() {
    var kw = $('search-box').value.trim();
    var panel = $('search-result');
    var list = $('chat-list');
    if (!kw) {
      panel.hidden = true; panel.innerHTML = '';
      list.hidden = false;
      $('chat-empty-tip').hidden = (state.friends.length + state.groups.length) > 0;
      return;
    }
    list.hidden = true;
    $('chat-empty-tip').hidden = true;
    panel.hidden = false; panel.innerHTML = '';

    var q = kw.toLowerCase();
    var local = state.friends.filter(function (f) {
      var hay = [f.phone, f.nickname, f.remark, (f.remark ? f.nickname : '')]
        .filter(Boolean).join(' ').toLowerCase();
      return hay.indexOf(q) !== -1;
    });

    // 已加入的群聊：按群名匹配（置顶群优先，其余按最近会话时间）
    var localG = (state.groups || []).filter(function (g) {
      return String(g.name || '').toLowerCase().indexOf(q) !== -1;
    });

    function pickConv(x) {
      $('search-box').value = '';
      onUnifiedSearch();
      openChat(x);
    }

    if (localG.length) {
      var gPin = localG.filter(function (g) { return g.pinned; });
      var gNor = localG.filter(function (g) { return !g.pinned; });
      sortByRecent(gPin);
      sortByRecent(gNor);
      panel.appendChild(el('div', 'list-section', '群聊'));
      gPin.concat(gNor).forEach(function (g) {
        panel.appendChild(makeGroupRow(g, pickConv));
      });
    }

    renderGroupedFriends(panel, local, pickConv);

    if (local.length === 0 && localG.length === 0) {
      panel.appendChild(el('div', 'note', '没有找到相关好友或群聊'));
    }
  }

  /* ---------- 编辑好友备注（v304：改为弹层输入，手机 WebView 不支持 prompt） ---------- */
  function editRemark(f) {
    var cur = f.remark || '';
    var mask = el('div', 'modal remark-modal');
    var card = el('div', 'modal-card remark-card');
    var title = el('div', 'remark-title', '设置备注');
    var inp = document.createElement('input');
    inp.type = 'text';
    inp.className = 'remark-input';
    inp.maxLength = 20;
    inp.placeholder = '留空则清除备注';
    inp.value = cur;
    var row = el('div', 'remark-row');
    var ok = el('button', 'btn-mini bond-gm-go', '保存'); ok.type = 'button';
    var no = el('button', 'btn-mini', '取消'); no.type = 'button';
    row.appendChild(ok); row.appendChild(no);
    card.appendChild(title); card.appendChild(inp); card.appendChild(row);
    mask.appendChild(card);
    document.body.appendChild(mask);
    mask.classList.add('open');
    var close = function () { domRemove(mask); };
    mask.addEventListener('click', function (e) { if (e.target === mask) close(); });
    no.onclick = close;
    ok.onclick = function () {
      var val = (inp.value || '').trim().slice(0, 20);
      var payload = { updated_at: new Date().toISOString() };
      if (f.iAmRequester) payload.requester_remark = val || null;
      else payload.addressee_remark = val || null;
      ok.disabled = true;
      sb.from('friendships').update(payload).eq('id', f.relId)
        .then(function (r) {
          if (r.error) throw r.error;
          f.remark = val || null;
          renderFriends();
          if (state.active && state.active.id === f.id) {
            $('peer-name').textContent = displayName(f);
            $('peer-avatar').textContent = initialOf(f.remark || f.nickname);
          }
          close();
          toast(val ? '已设置备注：' + val : '已清除备注');
        })
        .catch(function (e) { ok.disabled = false; toast(friendlyError(e)); });
    };
    try { inp.focus(); } catch (e) {}
  }

  /* ---------- 删除好友 ---------- */
  var pendingDelFriend = null;

  function deleteFriend(f) {
    if (!f.relId) { toast('找不到好友关系记录'); return; }
    pendingDelFriend = f;
    $('del-friend-text').textContent =
      '确定删除好友「' + (f.remark || f.nickname) + '」吗？\n删除后将从双方好友列表中移除（聊天记录仍保留）。';
    showModal('del-friend-modal');
  }

  function closeDelFriend() {
    hideModal('del-friend-modal');
    pendingDelFriend = null;
  }

  function confirmDelFriend() {
    var f = pendingDelFriend;
    if (!f) return;
    hideModal('del-friend-modal');
    pendingDelFriend = null;
    sb.from('friendships').delete().eq('id', f.relId)
      .then(function (r) {
        if (r.error) throw r.error;
        toast('已删除好友');
        return loadRelations();
      })
      .then(function () {
        // loadRelations 内部会在当前会话好友已不存在时收起聊天窗
        $('peer-del-btn').hidden = true;
      })
      .catch(function (e) { toast(friendlyError(e)); });
  }

  $('del-friend-close').addEventListener('click', closeDelFriend);
  $('del-friend-cancel').addEventListener('click', closeDelFriend);
  $('del-friend-confirm').addEventListener('click', confirmDelFriend);

  // 一键清空与某好友的全部聊天记录（仅本端删除，对方无感、不可恢复）
  var pendingClearPeer = null;
  function openClearModal(peer) {
    pendingClearPeer = peer;
    $('clear-msgs-text').textContent =
      '确定清空与「' + displayName(peer) + '」的全部聊天记录吗？\n仅自己不可见，对方仍保留记录，且不可恢复。';
    showModal('clear-msgs-modal');
  }
  function closeClearModal() {
    hideModal('clear-msgs-modal');
    pendingClearPeer = null;
  }
  function confirmClearMessages() {
    var peer = pendingClearPeer;
    if (!peer) return;
    hideModal('clear-msgs-modal');
    pendingClearPeer = null;
    var btn = $('clear-msgs-confirm');
    if (btn) { btn.disabled = true; btn.textContent = '清空中…'; }
    // 乐观清空：先立即移除本地所有消息（含旧的单条删除占位），避免 RPC 失败时旧内容残留
    var box = $('messages');
    if (box) { box.innerHTML = ''; box.appendChild(el('div', 'day-sep', EMPTY_TIP)); }
    // 清空的同时抹掉该会话未读，避免列表上残留一个点不掉的红点
    if (state.unread[peer.id]) { delete state.unread[peer.id]; renderFriends(); }
    sb.rpc('clear_messages_for_me', { p_peer_id: peer.id })
      .then(function (r) {
        if (r && r.error) throw r.error;
        toast('已清空聊天记录（仅自己可见）');
        // 后端成功：从 DB 重拉当前会话，被本端删除的消息因 renderMessage 返回 null 而不会渲染
        if (state.active && state.active.id === peer.id) openChat(state.active);
      })
      .catch(function (e) {
        var msg = friendlyError(e);
        // 后端函数不存在（多半是没执行迁移 SQL）：已在本地隐藏，明确提示根因
        if (/does not exist|could not find|undefined function|42883/i.test(msg)) {
          toast('后端未生效：请先在 Supabase 执行 20260804_clear_messages.sql（本机已临时隐藏）');
        } else {
          toast('清空失败：' + msg);
        }
      })
      .then(function () {
        if (btn) { btn.disabled = false; btn.textContent = '清空'; }
      });
  }

  $('clear-msgs-close').addEventListener('click', closeClearModal);
  $('clear-msgs-cancel').addEventListener('click', closeClearModal);
  $('clear-msgs-confirm').addEventListener('click', confirmClearMessages);

  /* ============================================================
   *  个人设置（头像 + 名称）
   * ============================================================ */
  var pendingAvatar = null;   // 待保存的新头像路径（null 表示未改动）

  function openSettings() {
    if (!state.profile) return;
    pendingAvatar = null;
    $('settings-name').value = state.profile.nickname || '';
    setAvatar($('settings-avatar'), {
      nickname: state.profile.nickname,
      phone: state.profile.phone,
      avatarPath: state.profile.avatar_path
    });
    resetPwdFields();
    loadDeviceSessions();
    loadMyCodes();
    var hp = $('hide-phone-toggle');
    if (hp) hp.checked = !!state.hidePhone;
    refreshAppealSection();
    loadMyReactCounts();   // v297：广场互动数量
    // 账号找回后强制改密码：显示提示条，并禁用关闭
    $('force-pwd-banner').hidden = !state.forceChangePwd;
    // 强制改密码期间不允许注销账号 / 进入 GM 后台（先完成安全流程）
    var dab = $('delete-account-btn');
    if (dab) dab.hidden = !!state.forceChangePwd;
    var gob = $('gm-open-btn');
    if (gob) gob.hidden = !isGmAdmin() || !!state.forceChangePwd;
    // v291：开发者 / 次级开发者（state.isDev 已含两者）可进入简易后台
    var sob = $('sgm-open-btn');
    if (sob) sob.hidden = !state.isDev || !!state.forceChangePwd;
    showModal('settings-modal');
    // 在弹窗打开后再加载称号，便于把已看过的称号标记为已读（清除红点）
    loadMyTitles();
  }

  function closeSettings() {
    if (state.forceChangePwd) {
      toast('出于安全，请先修改密码后再关闭');
      return;
    }
    hideModal('settings-modal');
    pendingAvatar = null;
  }

  // 个人设置「禁言申诉」区块：根据当前禁言状态与已有申诉展示
  function refreshAppealSection() {
    var hint = $('appeal-status-hint');
    var btn = $('appeal-open-btn');
    if (!hint || !btn) return;
    var u = state.mutedUntil;
    if (u && new Date(u).getTime() > Date.now()) {
      hint.textContent = '你已被禁言，' + formatMuteDuration(u) + '后自动解除。如认为有误，可提交申诉。';
      btn.hidden = false;
    } else {
      hint.textContent = '你当前未被禁言。';
      btn.hidden = true;
    }
    // 若已有申诉，按状态展示并禁用按钮
    sb.rpc('get_my_mute_appeal').then(function (r) {
      if (r.error) return;
      var row = (r.data && r.data[0]) || null;
      if (!row) return;
      if (row.status === 'pending') {
        hint.textContent = '你的禁言申诉正在审核中，请耐心等待。';
        btn.hidden = true;
      } else if (row.status === 'approved') {
        hint.textContent = '你的禁言申诉已通过，禁言已解除。';
        btn.hidden = true;
      } else if (row.status === 'rejected') {
        hint.textContent = '你的禁言申诉未通过。';
        btn.hidden = false;
      }
    }).catch(function () {});
  }

  // 个人设置内「切换账号」：登出当前账号并返回登录页，保留已记住的账号列表，
  // 下次可在登录页点选；强制改密码期间禁用。
  function switchAccountFromSettings() {
    if (state.forceChangePwd) {
      toast('出于安全，请先修改密码后再切换账号');
      return;
    }
    if (state.deviceToken) {
      // Supabase query builder 是 thenable 而非完整 Promise，必须先 .then() 再 .catch()
      sb.from('device_sessions').delete().eq('token', state.deviceToken)
        .then(function () {})
        .catch(function () {});
    }
    pendingAvatar = null;
    hideModal('settings-modal');
    // 无论 signOut 成功与否都兜底回到登录页（与登出按钮一致），并刷新账号列表
    sb.auth.signOut({ scope: 'local' })
      .then(function () { teardown(); initLoginRemembered(); })
      .catch(function () { teardown(); initLoginRemembered(); });
  }

  function resetPwdFields() {
    $('settings-newpwd').value = '';
    $('settings-confirm-pwd').value = '';
    $('change-pwd-error').hidden = true;
  }

  /* ============================================================
   *  注销账号（多步确认：确认 → 输入手机号+密码验证 → 再次确认 → 注销）
   * ============================================================ */

  // 步骤1：打开「确认要注销吗」
  function openDeleteAccount() {
    showModal('del-account-modal');
  }

  // 步骤2：进入输入手机号 + 密码验证
  function deleteAccountToVerify() {
    hideModal('del-account-modal');
    var ph = $('del-account-phone');
    ph.value = (state.profile && state.profile.phone) || '';
    $('del-account-pwd').value = '';
    $('del-account-verify-error').hidden = true;
    showModal('del-account-verify');
    try { ph.focus(); } catch (e) {}
  }

  // 步骤2 → 校验手机号与密码，通过后进入步骤3「再次确认」
  function deleteAccountVerify() {
    var phone = $('del-account-phone').value.trim();
    var pwd = $('del-account-pwd').value;
    var err = $('del-account-verify-error');
    err.hidden = true;

    if (!PHONE_RE.test(phone)) { err.textContent = '请输入正确的 11 位手机号'; err.hidden = false; return; }
    if (pwd.length < 6) { err.textContent = '密码至少 6 位'; err.hidden = false; return; }
    if (state.profile && phone !== state.profile.phone) {
      err.textContent = '输入的手机号与当前登录账号不一致';
      err.hidden = false; return;
    }

    var btn = $('del-account-verify-btn');
    btn.disabled = true; btn.textContent = '验证中…';
    // 用手机号+密码重新登录以验证身份（验证失败即密码错误）
    sb.auth.signInWithPassword({ email: emailFor(phone), password: pwd })
      .then(function (r) {
        if (r.error) throw r.error;
        hideModal('del-account-verify');
        $('del-account-final-phone').textContent = phone;
        showModal('del-account-final');
      })
      .catch(function (e) {
        err.textContent = friendlyError(e);
        err.hidden = false;
        btn.disabled = false; btn.textContent = '确认';
      });
  }

  // 步骤3：最终确认 → 调用 RPC 删除账号
  function deleteAccountCommit() {
    var btn = $('del-account-final-btn');
    btn.disabled = true; btn.textContent = '注销中…';
    sb.rpc('delete_my_account')
      .then(function (r) {
        if (r && r.error) throw r.error;
        hideModal('del-account-final');
        toast('账号已注销');
        // 清除本机该账号痕迹（移除记住的账号、登录标记、设备令牌）
        try { clearCurrentAccountLocal(); } catch (e) {}
        // 作废会话并回到登录页（RPC 已删除用户，signOut 兜底）
        sb.auth.signOut({ scope: 'local' })
          .then(function () { teardown(); initLoginRemembered(); })
          .catch(function () { teardown(); initLoginRemembered(); });
      })
      .catch(function (e) {
        var msg = (e && (e.message || e.error_description)) || '';
        if (/delete_my_account|could not find|function .* does not exist|schema .* does not exist/i.test(msg)) {
          toast('注销失败：请先在 Supabase 执行 20260802_delete_account.sql 迁移');
        } else {
          toast('注销失败：' + friendlyError(e));
        }
        btn.disabled = false; btn.textContent = '确认注销';
      });
  }

  /* ============================================================
   *  绝对管理员（GM）后台
   *  入口在个人设置底部（刻意隐蔽）；输入口令后进入页面内覆盖层，
   *  可搜索全站用户、查看其群聊/好友，并强制删除群聊/好友/账号。
   *  口令仅存于本次会话内存，不写入 localStorage；所有 GM 操作 RPC
   *  均在数据库端再次校验口令（gm_check），保证前端拿不到口令也能拦住。
   * ============================================================ */
  var gmPwd = '';        // 本次会话的管理员口令（仅内存）
  var gmCurrent = null;  // 当前正在查看的目标用户 { uid, name, phone, lastActive, userNo }
  // 管理员账号 uid（须与数据库 gm_admin_uid() 一致）。仅用于控制 GM 入口的可见性，
  // 真正的权限仍由后端 gm_check 校验 auth.uid() === gm_admin_uid() 且口令正确，前端拿不到权限。
  var GM_ADMIN_UID = '66f0744b-007b-4d5f-a9bc-2c5e4462baf9';

  // 从后端取“绝对管理员”uid（权威来源，避免前端硬编码漂移）。
  // 取不到（如尚未执行 gm_panel SQL）时回退到上面的常量，保证本机管理员依旧可见入口。
  function refreshGmAdmin() {
    try {
      sb.rpc('gm_admin_uid')
        .then(function (r) {
          if (r && !r.error && r.data) state.gmAdminUid = r.data;
          else state.gmAdminUid = GM_ADMIN_UID;
        })
        .catch(function () { state.gmAdminUid = GM_ADMIN_UID; });
    } catch (e) {
      state.gmAdminUid = GM_ADMIN_UID;
    }
  }

  function isGmAdmin() {
    var a = state.gmAdminUid || GM_ADMIN_UID;
    return !!state.uid && state.uid === a;
  }


  function openGmEntry() {
    $('gm-pwd-input').value = '';
    $('gm-pwd-error').hidden = true;
    var btn = $('gm-pwd-confirm');
    if (btn) { btn.disabled = false; btn.textContent = '进入'; }
    showModal('gm-pwd-modal');
    try { $('gm-pwd-input').focus(); } catch (e) {}
  }

  function gmTryAuth() {
    var pwd = $('gm-pwd-input').value;
    var err = $('gm-pwd-error');
    var btn = $('gm-pwd-confirm');
    function resetBtn() { if (btn) { btn.disabled = false; btn.textContent = '进入'; } }
    err.hidden = true;
    if (!pwd) { err.textContent = '请输入口令'; err.hidden = false; return; }
    btn.disabled = true; btn.textContent = '验证中…';
    try {
      sb.rpc('gm_auth', { p_pwd: pwd })
        .then(function (r) {
          if (r.error) throw r.error;
          if (!r.data) throw new Error('GM_AUTH_FAIL');
          gmPwd = pwd;
          state.gm2Role = null;   // 站长口令进入：完整 GM 权限
          hideModal('gm-pwd-modal');
          closeSettings();
          openGmPanel();
        })
        .catch(function (e) {
          var m = (e && (e.message || '')) || '';
          err.textContent = /GM_AUTH_FAIL|GM_FORBIDDEN/.test(m)
            ? '口令错误或非管理员账号，无法进入'
            : '请求失败：' + friendlyError(e);
          err.hidden = false;
        })
        .then(resetBtn, resetBtn);
    } catch (e) {
      err.textContent = '请求异常，请重试';
      err.hidden = false;
      resetBtn();
    }
  }

  function openGmPanel() {
    state.gmPanelOpen = true;
    // v293：标题按进入身份显示（次级开发者 / 开发者进入时为「管理后台」）
    var ttl = document.querySelector('#gm-panel .gm-title');
    if (ttl) {
      ttl.textContent = state.gm2Role === 'subdev' ? '管理后台 · 次级开发者'
                      : (state.gm2Role === 'dev' ? '管理后台 · 开发者' : 'GM 后台 · 绝对管理员');
    }
    $('gm-search-input').value = '';
    $('gm-results').innerHTML = '';
    $('gm-detail').innerHTML = '<div class="gm-detail-empty">点击左侧用户查看管理详情</div>';
    showModal('gm-panel');
    try { $('gm-search-input').focus(); } catch (e) {}
    gmFeedbackBadge();
    // 默认「用户管理」标签：自动加载全部用户，按编号升序展示
    gmSearch();
  }

  function closeGm() { state.gmPanelOpen = false; stopGmPolling(); hideModal('gm-panel'); }

  function gmSearch() {
    var q = $('gm-search-input').value.trim();
    var box = $('gm-results');
    box.innerHTML = '<div class="gm-empty">' + (q ? '搜索中…' : '加载中…') + '</div>';
    $('gm-detail').innerHTML = '<div class="gm-detail-empty">点击左侧用户查看管理详情</div>';
    sb.rpc('gm_search_users', { p_pwd: gmPwd, p_query: q })
      .then(function (r) {
        if (r.error) throw r.error;
        var rows = r.data || [];
        if (!rows.length) { box.innerHTML = '<div class="gm-empty">未找到匹配用户</div>'; return; }
        box.innerHTML = '';
        rows.forEach(function (u) {
          var card = el('div', 'gm-user');
          var main = el('div', 'gm-user-main');
          var av = el('div', 'avatar sm');
          // v287：用户管理列表显示真实头像；无头像/加载失败仍回退首字母占位
          setAvatar(av, { nickname: u.nickname, phone: u.phone, avatarPath: u.avatar_path });
          var info = el('div', 'gm-user-info');
          info.appendChild(el('div', 'gm-user-name', u.nickname || '(无昵称)'));
          info.appendChild(el('div', 'gm-user-phone', u.phone || ''));
          var onNow = onlineFromIso(u.last_active);
          info.appendChild(el('div', 'gm-user-online ' + (onNow ? 'on' : 'off'), onlineText(u.last_active)));
          if (u.user_number != null) info.appendChild(el('div', 'gm-user-no', '编号 #' + u.user_number));
          main.appendChild(av); main.appendChild(info);
          var btn = el('button', 'btn-mini', '管理');
          btn.type = 'button';
          btn.onclick = function () { gmLoadDetail(u.id, u.nickname, u.phone, u.last_active, u.user_number); };
          card.appendChild(main); card.appendChild(btn);
          box.appendChild(card);
        });
      })
      .catch(function (e) {
        var m = (e && (e.message || '')) || '';
        if (/GM_AUTH_FAIL/.test(m)) box.innerHTML = '<div class="gm-empty">口令已失效，请重新进入</div>';
        else box.innerHTML = '<div class="gm-empty">搜索失败：' + friendlyError(e) + '</div>';
      });
  }

  function gmLoadDetail(uid, name, phone, lastActive, userNo) {
    gmCurrent = { uid: uid, name: name, phone: phone, lastActive: lastActive, userNo: userNo };
    var box = $('gm-detail');
    box.innerHTML = '<div class="gm-loading">加载中…</div>';
    sb.rpc('gm_list_user_groups', { p_pwd: gmPwd, p_user_id: uid })
      .then(function (gr) {
        if (gr.error) throw gr.error;
        return sb.rpc('gm_list_user_friends', { p_pwd: gmPwd, p_user_id: uid })
          .then(function (fr) {
            if (fr.error) throw fr.error;
            var friends = fr.data || [];
            var friendIds = friends.map(function (f) { return f.other_id; }).filter(Boolean);
            var onlinePromise = Promise.resolve({});
            if (friendIds.length) {
              onlinePromise = sb.from('profiles').select('id, last_active').in('id', friendIds)
                .then(function (r) {
                  var map = {};
                  if (!r.error) (r.data || []).forEach(function (p) { map[p.id] = p.last_active; });
                  return map;
                })
                .catch(function () { return {}; });
            }
            return onlinePromise.then(function (friendOnlineMap) {
              // 聊天对象（含已删除好友）：独立拉取，拉不到（未执行迁移 SQL）时降级为空，不影响主信息
              return sb.rpc('gm_list_user_chat_peers', { p_pwd: gmPwd, p_user_id: uid })
                .then(function (pr) {
                  var peers = pr.error ? [] : (pr.data || []);
                  return sb.rpc('gm_get_user_friend_code', { p_pwd: gmPwd, p_user_id: uid })
                    .then(function (cr) {
                      var permCode = (cr.data && cr.data[0] && cr.data[0].perm_code) || '';
                      renderGmDetail(uid, name, phone, gr.data || [], friends, peers, lastActive, friendOnlineMap, permCode);
                    })
                    .catch(function () {
                      renderGmDetail(uid, name, phone, gr.data || [], friends, peers, lastActive, friendOnlineMap, '');
                    });
                })
                .catch(function () {
                  renderGmDetail(uid, name, phone, gr.data || [], friends, [], lastActive, friendOnlineMap, '');
                });
            });
          });
      })
      .catch(function (e) {
        var m = (e && (e.message || '')) || '';
        if (/GM_AUTH_FAIL/.test(m)) box.innerHTML = '<div class="gm-empty">口令已失效，请重新进入</div>';
        else box.innerHTML = '<div class="gm-empty">加载失败：' + friendlyError(e) + '</div>';
      });
  }

  function renderGmDetail(uid, name, phone, groups, friends, peers, lastActive, friendOnlineMap, permCode) {
    var box = $('gm-detail');
    box.innerHTML = '';
    var userNo = gmCurrent ? gmCurrent.userNo : null;

    var head = el('div', 'gm-detail-head');
    head.appendChild(el('div', 'gm-detail-name', (name || '(无昵称)') + '  ·  ' + (phone || '')));
    if (userNo != null) head.appendChild(el('div', 'gm-detail-no', '编号 #' + userNo));
    if (lastActive) {
      var onNow = onlineFromIso(lastActive);
      head.appendChild(el('div', 'gm-detail-online ' + (onNow ? 'on' : 'off'), onlineText(lastActive)));
    }
    var accBtn = el('button', 'btn-danger gm-acc-del', '注销该账号');
    accBtn.type = 'button';
    accBtn.onclick = function () { gmForceDeleteAccount(uid, name); };
    head.appendChild(accBtn);
    box.appendChild(head);

    // 永久好友码（GM 专属查看，仅本人/GM 可见；带复制按钮）
    if (permCode) {
      var codeRow = el('div', 'gm-detail-code');
      codeRow.appendChild(el('span', 'gm-detail-code-label', '永久好友码：'));
      codeRow.appendChild(el('span', 'gm-detail-code-val', permCode));
      var copyBtn = el('button', 'btn-mini gm-code-copy', '复制');
      copyBtn.type = 'button';
      copyBtn.onclick = function () {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(permCode).then(function () { toast('已复制好友码'); }, function () { toast('复制失败'); });
        } else {
          toast('当前环境不支持复制');
        }
      };
      codeRow.appendChild(copyBtn);
      box.appendChild(codeRow);
    }

    // 搜索框：过滤该用户的好友 / 群聊
    var search = el('input', 'gm-detail-search');
    search.type = 'text';
    search.id = 'gm-detail-search';
    search.placeholder = '搜索该用户的好友 / 群聊';
    search.oninput = function () { renderGmDetailLists(this.value.trim()); };
    box.appendChild(search);

    box.appendChild(el('div', 'gm-subtitle', '群聊（' + groups.length + '）'));
    var groupsBox = el('div', 'gm-list-box');
    groupsBox.id = 'gm-detail-groups';
    box.appendChild(groupsBox);

    box.appendChild(el('div', 'gm-subtitle', '好友（' + friends.length + '）'));
    var friendsBox = el('div', 'gm-list-box');
    friendsBox.id = 'gm-detail-friends';
    box.appendChild(friendsBox);

    box.appendChild(el('div', 'gm-subtitle', '聊天对象（含已删除好友）'));
    var peersBox = el('div', 'gm-list-box');
    peersBox.id = 'gm-detail-peers';
    box.appendChild(peersBox);

    state.gmDetailData = {
      uid: uid, name: name, phone: phone,
      groups: groups, friends: friends, peers: peers,
      friendOnlineMap: friendOnlineMap || {}, lastActive: lastActive
    };
    renderGmDetailLists('');
    renderGmUserTitles(uid);
    renderGmMuteSection(uid);
  }

  function renderGmDetailLists(q) {
    var d = state.gmDetailData;
    if (!d) return;
    var lc = q.toLowerCase();
    var uid = d.uid;
    var friendMap = d.friendOnlineMap || {};

    var groupsBox = $('gm-detail-groups');
    var friendsBox = $('gm-detail-friends');
    var peersBox = $('gm-detail-peers');
    if (!groupsBox || !friendsBox || !peersBox) return;

    // 群聊
    var gFiltered = d.groups.filter(function (g) {
      if (!q) return true;
      return (g.name || '').toLowerCase().indexOf(lc) >= 0;
    });
    groupsBox.innerHTML = '';
    if (!gFiltered.length) {
      groupsBox.appendChild(el('div', 'gm-empty', q ? '无匹配群聊' : '无群聊'));
    } else {
      gFiltered.forEach(function (g) {
        var row = el('div', 'gm-row');
        var txt = el('div', 'gm-row-text');
        txt.appendChild(el('div', 'gm-row-name', g.name));
        txt.appendChild(el('div', 'gm-row-sub', (g.is_owner ? '群主' : '成员') + ' · ' + (g.member_count || 0) + ' 人'));
        row.appendChild(txt);
        var b = el('button', 'btn-mini gm-danger', '强制删除');
        b.type = 'button';
        b.onclick = function () { gmForceDeleteGroup(uid, g.group_id, g.name); };
        row.appendChild(b);
        var chatBtn = el('button', 'btn-mini', '聊天');
        chatBtn.type = 'button';
        if (state.gm2Role === 'subdev') { chatBtn.hidden = true; chatBtn.style.display = 'none'; }
        chatBtn.onclick = function () { gmOpenGroupChat(g.group_id, g.name, uid); };
        row.appendChild(chatBtn);
        groupsBox.appendChild(row);
      });
    }

    // 好友（同时显示在线状态）
    var fFiltered = d.friends.filter(function (f) {
      if (!q) return true;
      var la = friendMap[f.other_id];
      var searchText = [
        f.other_nickname || '',
        f.other_phone || '',
        f.status || '',
        la ? onlineText(la) : ''
      ].join(' ').toLowerCase();
      return searchText.indexOf(lc) >= 0;
    });
    friendsBox.innerHTML = '';
    if (!fFiltered.length) {
      friendsBox.appendChild(el('div', 'gm-empty', q ? '无匹配好友' : '无好友'));
    } else {
      fFiltered.forEach(function (f) {
        var row = el('div', 'gm-row');
        var txt = el('div', 'gm-row-text');
        txt.appendChild(el('div', 'gm-row-name', f.other_nickname || '(无昵称)'));
        var sub = el('div', 'gm-row-sub');
        sub.appendChild(document.createTextNode((f.other_phone || '') + ' · ' + (f.status || '')));
        var la = friendMap[f.other_id];
        if (la) {
          var onNow = onlineFromIso(la);
          sub.appendChild(document.createTextNode(' · '));
          sub.appendChild(el('span', 'gm-detail-online ' + (onNow ? 'on' : 'off'), onlineText(la)));
        }
        txt.appendChild(sub);
        row.appendChild(txt);
        var b = el('button', 'btn-mini gm-danger', '删除好友');
        b.type = 'button';
        b.onclick = function () { gmForceDeleteFriend(uid, f.other_id, f.other_nickname); };
        row.appendChild(b);
        var chatBtn = el('button', 'btn-mini', '聊天');
        chatBtn.type = 'button';
        if (state.gm2Role === 'subdev') { chatBtn.hidden = true; chatBtn.style.display = 'none'; }
        chatBtn.onclick = function () { gmOpenDmChat(uid, f.other_id, f.other_nickname); };
        row.appendChild(chatBtn);
        friendsBox.appendChild(row);
      });
    }

    // 聊天对象（含已删除好友）
    var deletedPeers = (d.peers || []).filter(function (p) {
      return !p.friendship_status || p.friendship_status !== 'accepted';
    });
    var pFiltered = deletedPeers.filter(function (p) {
      if (!q) return true;
      return ((p.other_nickname || '') + ' ' + (p.other_phone || '')).toLowerCase().indexOf(lc) >= 0;
    });
    peersBox.innerHTML = '';
    if (!pFiltered.length) {
      peersBox.appendChild(el('div', 'gm-empty', q ? '无匹配聊天对象' : '无历史聊天对象'));
    } else {
      pFiltered.forEach(function (p) {
        var row = el('div', 'gm-row');
        var txt = el('div', 'gm-row-text');
        var nameRow = el('div', 'gm-row-name');
        nameRow.appendChild(document.createTextNode(p.other_nickname || '(无昵称)'));
        nameRow.appendChild(el('span', 'gm-deleted-tag', '已删除'));
        txt.appendChild(nameRow);
        txt.appendChild(el('div', 'gm-row-sub', (p.other_phone || '')));
        row.appendChild(txt);
        var chatBtn = el('button', 'btn-mini', '聊天');
        chatBtn.type = 'button';
        if (state.gm2Role === 'subdev') { chatBtn.hidden = true; chatBtn.style.display = 'none'; }
        chatBtn.onclick = function () { gmOpenDmChat(uid, p.other_id, p.other_nickname); };
        row.appendChild(chatBtn);
        peersBox.appendChild(row);
      });
    }
  }

  // GM 用户详情里的「禁言管理」区块
  function renderGmMuteSection(uid) {
    var box = $('gm-detail');
    var sec = el('div', 'gm-mute-sec');
    sec.appendChild(el('div', 'gm-subtitle', '禁言管理'));
    var status = el('div', 'gm-mute-status', '加载中…');
    sec.appendChild(status);
    var row = el('div', 'gm-mute-row');
    var durLabel = el('span', 'gm-mute-label', '禁言时长：');
    var inpD = el('input', 'gm-dur-input'); inpD.type = 'number'; inpD.min = '0'; inpD.max = '365'; inpD.value = '0'; inpD.placeholder = '天';
    var inpH = el('input', 'gm-dur-input'); inpH.type = 'number'; inpH.min = '0'; inpH.max = '23'; inpH.value = '0'; inpH.placeholder = '时';
    var inpM = el('input', 'gm-dur-input'); inpM.type = 'number'; inpM.min = '0'; inpM.max = '59'; inpM.value = '30'; inpM.placeholder = '分';
    var muteBtn = el('button', 'btn-mini', '禁言'); muteBtn.type = 'button';
    var unmuteBtn = el('button', 'btn-mini gm-danger', '立即解除'); unmuteBtn.type = 'button';
    row.appendChild(durLabel);
    row.appendChild(inpD); row.appendChild(inpH); row.appendChild(inpM);
    row.appendChild(muteBtn); row.appendChild(unmuteBtn);
    sec.appendChild(row);
    box.appendChild(sec);

    function refresh() {
      sb.rpc('gm_get_user_mute', { p_pwd: gmPwd, p_user_id: uid })
        .then(function (r) {
          if (r.error) throw r.error;
          var u = r.data || null;
          status.textContent = u
            ? ('禁言中，将于 ' + formatMuteUntil(u) + ' 自动解除')
            : '未禁言';
        })
        .catch(function () { status.textContent = '状态获取失败'; });
    }
    muteBtn.onclick = function () {
      var d = parseInt(inpD.value, 10) || 0;
      var h = parseInt(inpH.value, 10) || 0;
      var m = parseInt(inpM.value, 10) || 0;
      if (d < 0 || h < 0 || h > 23 || m < 0 || m > 59) { toast('请填写有效的禁言时长'); return; }
      if (d === 0 && h === 0 && m === 0) { toast('请至少填写 1 分钟'); return; }
      sb.rpc('gm_mute_user', { p_pwd: gmPwd, p_user_id: uid, p_days: d, p_hours: h, p_minutes: m })
        .then(function (r) {
          if (r.error) throw r.error;
          toast('已禁言 ' + muteLenText(d, h, m));
          refresh();
        })
        .catch(function (e) { toast('禁言失败：' + friendlyError(e)); });
    };
    unmuteBtn.onclick = function () {
      sb.rpc('gm_unmute_user', { p_pwd: gmPwd, p_user_id: uid })
        .then(function (r) {
          if (r.error) throw r.error;
          toast('已解除禁言');
          refresh();
        })
        .catch(function (e) { toast('解除失败：' + friendlyError(e)); });
    };
    refresh();
  }

  function gmForceDeleteGroup(uid, gid, gname) {
    if (!window.confirm('确认强制删除群聊「' + (gname || gid) + '」？该群所有成员与消息将一并删除。')) return;
    sb.rpc('gm_force_delete_group', { p_pwd: gmPwd, p_group_id: gid })
      .then(function (r) {
        if (r.error) throw r.error;
        toast('已强制删除群聊：' + (gname || ''));
        if (gmCurrent && gmCurrent.uid === uid) gmLoadDetail(gmCurrent.uid, gmCurrent.name, gmCurrent.phone, gmCurrent.lastActive, gmCurrent.userNo);
      })
      .catch(function (e) { toast('删除失败：' + friendlyError(e)); });
  }

  function gmForceDeleteFriend(uid, otherId, otherName) {
    if (!window.confirm('确认删除该好友关系（' + (otherName || otherId) + '）？双方都会失去这段好友关系。')) return;
    sb.rpc('gm_force_delete_friendship', { p_pwd: gmPwd, p_user_a: uid, p_user_b: otherId })
      .then(function (r) {
        if (r.error) throw r.error;
        toast('已删除好友关系：' + (otherName || ''));
        if (gmCurrent && gmCurrent.uid === uid) gmLoadDetail(gmCurrent.uid, gmCurrent.name, gmCurrent.phone, gmCurrent.lastActive, gmCurrent.userNo);
      })
      .catch(function (e) { toast('删除失败：' + friendlyError(e)); });
  }

  function gmForceDeleteAccount(uid, name) {
    if (!window.confirm('确认注销账号「' + (name || uid) + '」？该账号及全部数据将被永久删除，不可恢复。')) return;
    sb.rpc('gm_force_delete_account', { p_pwd: gmPwd, p_user_id: uid })
      .then(function (r) {
        if (r.error) throw r.error;
        toast('已注销账号：' + (name || ''));
        $('gm-detail').innerHTML = '<div class="gm-detail-empty">点击左侧用户查看管理详情</div>';
        gmSearch();
      })
      .catch(function (e) { toast('注销失败：' + friendlyError(e)); });
  }

  // ---------- GM 群聊管理（搜索 / 成员在线 / 剥夺群主 / 移除成员 / 解散） ----------
  var gmGroupCurrent = null; // 当前正在查看的群 { gid, name }

  function openGmGroupsTab() {
    $('gm-group-search-input').value = '';
    $('gm-group-results').innerHTML = '';
    $('gm-group-detail').hidden = true;
    $('gm-group-detail').innerHTML = '';
  }

  function openGmAppealsTab(silent) {
    var box = $('gm-appeal-list');
    if (!box) return;
    if (!silent) box.innerHTML = '<div class="gm-loading">加载中…</div>';
    sb.rpc('gm_list_mute_appeals', { p_pwd: gmPwd })
      .then(function (r) {
        if (r.error) throw r.error;
        state.gmAppealsAll = r.data || [];
        renderGmAppeals();
      })
      .catch(function (e) {
        var m = (e && (e.message || '')) || '';
        var box2 = $('gm-appeal-list');
        if (!box2) return;
        if (/BAD_PWD|GM_AUTH_FAIL/.test(m)) box2.innerHTML = '<div class="gm-empty">口令已失效，请重新进入</div>';
        else box2.innerHTML = '<div class="gm-empty">加载失败：' + friendlyError(e) + '</div>';
      });
  }

  function renderGmAppeals() {
    var box = $('gm-appeal-list');
    if (!box) return;
    var kw = ((($('gm-appeal-search') && $('gm-appeal-search').value) || '').trim().toLowerCase());
    var rows = state.gmAppealsAll || [];
    if (kw) {
      rows = rows.filter(function (a) {
        var n = (a.nickname || '').toLowerCase();
        var p = (a.phone || '').toLowerCase();
        return n.indexOf(kw) >= 0 || p.indexOf(kw) >= 0;
      });
    }
    box.innerHTML = '';
    if (!rows.length) { box.innerHTML = '<div class="gm-empty">' + (kw ? '无匹配结果' : '暂无禁言申诉') + '</div>'; return; }
    rows.forEach(function (a) { box.appendChild(buildAppealCard(a, 'gm')); });
  }

  function gmReviewAppeal(id, action, name) {
    var verb = action === 'approve' ? '通过并解禁' : '驳回';
    if (!window.confirm('确认' + verb + '「' + (name || id) + '」的申诉？')) return;
    sb.rpc('gm_review_mute_appeal', { p_pwd: gmPwd, p_id: id, p_action: action })
      .then(function (r) {
        if (r.error) throw r.error;
        toast('已' + (action === 'approve' ? '通过，已解除禁言' : '驳回'));
        openGmAppealsTab();
      })
      .catch(function (e) { toast('操作失败：' + friendlyError(e)); });
  }

  // GM 后台「用户举报」列表（绝对管理员口令鉴权，留存、可搜索、不可删除、只读）
  function openGmUserReportsTab(silent) {
    var box = $('gm-userreport-list');
    if (box && !silent) box.innerHTML = '<div class="gm-loading">加载中…</div>';
    sb.rpc('gm_list_user_reports', { p_pwd: gmPwd })
      .then(function (r) {
        if (r.error) throw r.error;
        state.gmUserReportsAll = r.data || [];
        renderGmUserReports();
      })
      .catch(function (e) {
        var m = (e && (e.message || '')) || '';
        var box2 = $('gm-userreport-list');
        if (!box2) return;
        box2.innerHTML = /GM_AUTH_FAIL/.test(m)
          ? '<div class="gm-empty">口令已失效，请重新进入</div>'
          : '<div class="gm-empty">加载失败：' + friendlyError(e) + '</div>';
      });
  }

  function renderGmUserReports() {
    var box = $('gm-userreport-list');
    if (!box) return;
    var kw = ((($('gm-userreport-search') && $('gm-userreport-search').value) || '').trim().toLowerCase());
    var rows = state.gmUserReportsAll || [];
    if (kw) {
      rows = rows.filter(function (rep) {
        var fields = [rep.reporter_nickname, rep.reporter_phone, rep.reported_name, rep.reported_kind, rep.target_ref, rep.detail, rep.report_type];
        return fields.some(function (f) { return (f || '').toLowerCase().indexOf(kw) >= 0; });
      });
    }
    box.innerHTML = '';
    if (!rows.length) { box.innerHTML = '<div class="gm-empty">' + (kw ? '无匹配结果' : '暂无用户举报') + '</div>'; return; }
    var CAP = 200;
    var shown = 0;
    rows.forEach(function (rep) {
      if (shown >= CAP) return;
      box.appendChild(renderUserReportCardGm(rep));
      shown++;
    });
    if (rows.length > CAP) {
      box.appendChild(el('div', 'gm-empty', '仅显示最近 ' + CAP + ' 条（共 ' + rows.length + ' 条）'));
    }
  }

  // 用户举报卡片（GM 后台版：展示内容 + 图片预览 + 处理按钮）
  function renderUserReportCardGm(rep) {
    var card = el('div', 'gm-report');
    var head = el('div', 'gm-report-head');
    var name = el('div', 'gm-report-name',
      (rep.reporter_nickname || '(匿名)') + ' 举报 ' + (rep.reported_name || (rep.reported_kind === 'group' ? '群聊' : '用户')));
    var badge = el('div', 'gm-report-badge' + (rep.status === 'handled' ? ' done' : ''),
      rep.status === 'handled' ? '已处理' : '待处理');
    head.appendChild(name); head.appendChild(badge);
    card.appendChild(head);

    var typeTxt = { nickname: '昵称', message: '信息', video: '视频', image: '图片', other: '其他' }[rep.report_type] || rep.report_type;
    card.appendChild(el('div', 'gm-report-sub',
      '类型：' + typeTxt + ' · 提交时间：' + (rep.created_at ? rep.created_at.replace('T', ' ').slice(0, 16) : '—')));

    if (rep.reporter_phone) card.appendChild(el('div', 'gm-report-sub', '举报人手机号：' + rep.reporter_phone));
    if (rep.reported_kind === 'user' && rep.reported_phone) card.appendChild(el('div', 'gm-report-sub', '被举报人手机号：' + rep.reported_phone));
    if (rep.target_ref)   card.appendChild(el('div', 'gm-report-line', '被举报内容：' + rep.target_ref));
    if (rep.detail)       card.appendChild(el('div', 'gm-report-line', '补充说明：' + rep.detail));

    if (rep.status !== 'handled') {
      var acts = el('div', 'gm-report-acts');
      var handleBtn = el('button', 'btn-mini', '处理');
      handleBtn.type = 'button';
      handleBtn.onclick = (function (rid) {
        return function () { gmHandleUserReport(rid); };
      })(rep.id);
      acts.appendChild(handleBtn);
      card.appendChild(acts);
    }

    if (rep.file_path) {
      var isVid = rep.report_type === 'video' || /\.(mp4|webm|mov|ogg|m4v)$/i.test(rep.file_path || '');
      var media = el('div', 'gm-report-media');
      var thumb = document.createElement(isVid ? 'video' : 'img');
      if (isVid) { thumb.controls = true; thumb.preload = 'metadata'; thumb.playsInline = true; }
      else { thumb.alt = '举报图片'; thumb.loading = 'lazy'; }
      thumb.className = 'report-thumb';
      media.appendChild(thumb);
      card.appendChild(media);
      signedUrl(rep.file_path).then(function (u) {
        if (!u) return;
        if (isVid) {
          thumb.src = u;
          thumb.onclick = function (e) { e.stopPropagation(); openReportPreview(u, true); };
        } else {
          thumb.src = u;
          thumb.onclick = function () { openReportPreview(u, false); };
        }
      });
    }
    return card;
  }

  // ---------- GM 问题反馈列表 ----------
  // v294：多条回复（开发者/次级开发者可各自回复同一条反馈）；已读仅标记本端
  function gmFbRoleLabel(role) {
    return role === 'admin' ? '站长' : (role === 'subdev' ? '次级开发者' : '开发者');
  }

  function openGmFeedbackTab(silent) {
    var list = $('gm-feedback-list');
    if (!list) return;
    if (!silent) list.innerHTML = '<div class="gm-loading">加载中…</div>';
    Promise.all([
      sb.rpc('gm_list_feedback', { p_pwd: gmPwd }),
      // 回复列表可能因后端 SQL 未执行而不存在 → 降级为旧版单条回复渲染
      sb.rpc('gm_list_feedback_replies', { p_pwd: gmPwd }).catch(function () { return { data: null }; })
    ])
      .then(function (rs) {
        if (rs[0].error) throw rs[0].error;
        var rows = rs[0].data || [];
        var repRows = (rs[1] && rs[1].data) || null;   // null = 后端未升级
        var repMap = {};
        (repRows || []).forEach(function (r) {
          (repMap[r.feedback_id] = repMap[r.feedback_id] || []).push(r);
        });
        list.innerHTML = '';
        updateFeedbackBadgeFromRows(rows);
        if (!rows.length) { list.innerHTML = '<div class="gm-empty">暂无反馈</div>'; return; }
        rows.forEach(function (f) {
          var card = el('div', 'gm-report');
          var head = el('div', 'gm-report-head');
          var name = el('div', 'gm-report-name', (f.nickname || '(无昵称)') + ' · ' + (f.phone || '—'));
          head.appendChild(name);
          // 已读状态：本端（read_by_me）；后端未升级时回退 status
          var unread = (repRows ? !f.read_by_me : f.status === 'new');
          var badge = el('div', 'gm-report-badge' + (unread ? '' : ' done'), unread ? '未读' : '已读');
          head.appendChild(badge);
          card.appendChild(head);
          card.appendChild(el('div', 'gm-report-sub', '提交时间：' + (f.created_at ? f.created_at.replace('T', ' ').slice(0, 16) : '—')));
          card.appendChild(el('div', 'gm-report-line', '内容：' + (f.content || '')));
          if (f.contact) card.appendChild(el('div', 'gm-report-sub', '联系方式：' + f.contact));

          // 回复列表（多条，按时间正序）
          var replies = repMap[f.id] || [];
          if (!repRows && f.dev_reply) {
            // 后端未升级：兼容旧的单条回复
            replies = [{ reply_id: f.id, replier_name: '开发者', replier_role: 'dev', content: f.dev_reply, created_at: f.dev_reply_at, _legacy: true }];
          }
          replies.forEach(function (r) {
            var rep = el('div', 'gm-report-reply');
            var repHead = el('div', 'gm-report-reply-head');
            repHead.appendChild(el('div', 'gm-report-reply-label', gmFbRoleLabel(r.replier_role) + ' ' + (r.replier_name || '') + '：'));
            if (!r._legacy) {
              var delBtn = el('button', 'btn-mini btn-danger-mini', '删除');
              delBtn.type = 'button';
              delBtn.onclick = (function (rid) {
                return function () { gmDeleteFeedbackReply(rid); };
              })(r.reply_id);
              repHead.appendChild(delBtn);
            }
            rep.appendChild(repHead);
            rep.appendChild(el('div', 'gm-report-reply-text', r.content));
            if (r.created_at) rep.appendChild(el('div', 'gm-report-sub', '回复时间：' + r.created_at.replace('T', ' ').slice(0, 16)));
            card.appendChild(rep);
          });

          // 回复框（多条回复互不覆盖，提交者可见全部）
          var replyWrap = el('div', 'gm-fb-reply');
          var ta = el('textarea', 'gm-fb-reply-input');
          ta.rows = 2;
          ta.placeholder = '输入回复内容（提交反馈的人可在「我的反馈」看到）';
          replyWrap.appendChild(ta);
          var replyBtn = el('button', 'btn-mini', '回复');
          replyBtn.type = 'button';
          replyBtn.onclick = function () { gmReplyFeedback(f.id, ta.value); };
          replyWrap.appendChild(replyBtn);
          card.appendChild(replyWrap);

          if (unread) {
            var acts = el('div', 'gm-row-acts');
            var read = el('button', 'btn-mini', '标记已读'); read.type = 'button';
            read.onclick = function () { gmMarkFeedbackRead(f.id); };
            acts.appendChild(read);
            card.appendChild(acts);
          }
          list.appendChild(card);
        });
      })
      .catch(function (e) {
        var m = (e && (e.message || '')) || '';
        if (/BAD_PWD|GM_AUTH_FAIL/.test(m)) list.innerHTML = '<div class="gm-empty">口令已失效，请重新进入</div>';
        else list.innerHTML = '<div class="gm-empty">加载失败：' + friendlyError(e) + '</div>';
      });
  }

  // 根据 feedback 列表计算未读数并更新 tab 徽章与面板计数（本端口径）
  function updateFeedbackBadgeFromRows(rows) {
    rows = rows || [];
    var unread = rows.filter(function (f) {
      return typeof f.read_by_me === 'boolean' ? !f.read_by_me : f.status === 'new';
    }).length;
    var tabBadge = $('gm-feedback-tab-badge');
    if (tabBadge) {
      tabBadge.textContent = unread > 99 ? '99+' : String(unread);
      tabBadge.classList.toggle('show', unread > 0);
    }
    var countEl = $('gm-feedback-count');
    if (countEl) {
      countEl.textContent = unread > 0 ? '新反馈 ' + unread + ' 条' : '无新反馈';
      countEl.classList.toggle('zero', unread === 0);
    }
  }

  // 拉取未读数（仅用于 GM 入口/切换 tab 时，不轮询）
  function gmFeedbackBadge() {
    if (!gmPwd) return;
    sb.rpc('gm_list_feedback', { p_pwd: gmPwd })
      .then(function (r) { if (r.error) return; updateFeedbackBadgeFromRows(r.data || []); })
      .catch(function () {});
  }

  function gmMarkFeedbackRead(id) {
    sb.rpc('gm_mark_feedback_read', { p_pwd: gmPwd, p_id: id })
      .then(function (r) { if (r.error) throw r.error; openGmFeedbackTab(true); })
      .catch(function (e) { toast('操作失败：' + friendlyError(e)); });
  }

  // 开发者回复反馈（留言给提交者）
  function gmReplyFeedback(id, text) {
    text = (text || '').trim();
    if (!text) { toast('回复内容不能为空'); return; }
    sb.rpc('gm_reply_feedback', { p_pwd: gmPwd, p_id: id, p_reply: text })
      .then(function (r) {
        if (r.error) throw r.error;
        toast('已回复');
        openGmFeedbackTab(true);
      })
      .catch(function (e) {
        var m = (e && (e.message || '')) || '';
        if (/REPLY_EMPTY|REPLY_TOO_SHORT/.test(m)) toast('回复内容不能为空');
        else if (/FEEDBACK_NOT_FOUND/.test(m)) toast('反馈不存在或已删除');
        else toast('回复失败：' + friendlyError(e));
      });
  }

  // GM 删除某条回复（p_id = 回复 id）
  function gmDeleteFeedbackReply(id) {
    if (!window.confirm('确定删除该回复？')) return;
    sb.rpc('gm_delete_feedback_reply', { p_pwd: gmPwd, p_id: id })
      .then(function (r) {
        if (r.error) throw r.error;
        toast('已删除回复');
        openGmFeedbackTab(true);
      })
      .catch(function (e) {
        var m = (e && (e.message || '')) || '';
        if (/REPLY_NOT_FOUND|FEEDBACK_NOT_FOUND/.test(m)) return toast('回复不存在或已删除');
        if (/PGRST201|function.*not found|Could not find|schema.*cache/.test(m)) {
          return window.alert('删除失败：后端函数 gm_delete_feedback_reply 不存在。\n请在 Supabase SQL Editor 执行 20260916_feedback_multi.sql 后再试。');
        }
        toast('删除失败：' + friendlyError(e));
      });
  }

  // GM 后台标记用户举报为已处理
  function gmHandleUserReport(id) {
    if (!window.confirm('确定将该举报标记为已处理？')) return;
    sb.rpc('gm_handle_user_report', { p_pwd: gmPwd, p_id: id })
      .then(function (r) {
        if (r.error) throw r.error;
        toast('已处理');
        openGmUserReportsTab(true);
      })
      .catch(function (e) {
        var m = (e && (e.message || '')) || '';
        if (/REPORT_NOT_FOUND/.test(m)) return toast('举报不存在或已删除');
        if (/PGRST201|function.*not found|Could not find|schema.*cache/.test(m)) {
          return window.alert('处理失败：后端函数 gm_handle_user_report 不存在。\n请在 Supabase SQL Editor 执行 20260824_gm_user_report_handle.sql 后再试。');
        }
        toast('处理失败：' + friendlyError(e));
      });
  }

  // 违禁词记录：列出「任意」被系统检测出的违禁词（含发给陌生人 / 群聊），不限于好友
  // GM 后台留存、可搜索、不可删除（仅批量禁言，不隐藏记录）
  function openGmWordLogTab(silent) {
    var box = $('gm-word-log-list');
    if (!box) return;
    if (!silent) box.innerHTML = '<div class="gm-loading">加载中…</div>';
    sb.rpc('gm_list_word_log', { p_pwd: gmPwd })
      .then(function (r) {
        if (r.error) return; // 兼容旧部署：函数不存在时静默
        state.gmWordLogAll = r.data || [];
        renderGmWordLog();
      })
      .catch(function () { var b = $('gm-word-log-list'); if (b) b.innerHTML = '<div class="gm-empty">暂无违禁词检测记录</div>'; });
  }

  function renderGmWordLog() {
    var box = $('gm-word-log-list');
    if (!box) return;
    var kw = ((($('gm-word-log-search') && $('gm-word-log-search').value) || '').trim().toLowerCase());
    var rows = state.gmWordLogAll || [];
    if (kw) {
      rows = rows.filter(function (w) {
        var fields = [w.nickname, w.phone, w.word, w.content, w.peer_name];
        return fields.some(function (f) { return (f || '').toLowerCase().indexOf(kw) >= 0; });
      });
    }
    box.innerHTML = '';
    if (!rows.length) { box.innerHTML = '<div class="gm-empty">' + (kw ? '无匹配结果' : '暂无违禁词检测记录') + '</div>'; return; }
    var CAP = 100;
    var shown = 0;
    rows.forEach(function (w) {
      if (shown >= CAP) return;
      box.appendChild(renderWordLogCard(w));
      shown++;
    });
    if (rows.length > CAP) {
      box.appendChild(el('div', 'gm-empty', '仅显示最近 ' + CAP + ' 条（共 ' + rows.length + ' 条）'));
    }
    var saG = $('gm-wl-selectall'); if (saG) saG.checked = false;
    updateWlCount('gm');
  }

  // 单条违禁词检测卡片（GM 后台与「管理员」面板共用）
  function renderWordLogCard(w, mode) {
    var card = el('div', 'gm-report');
    // 多选勾选框（批量禁言 / 不禁言 / 删除用）
    var selRow = el('div', 'wl-check-row');
    var cb = el('input');
    cb.type = 'checkbox';
    cb.className = 'wl-check';
    cb.setAttribute('data-id', w.id || '');
    if (w.user_id) cb.setAttribute('data-uid', w.user_id);
    cb.title = '选择此条';
    selRow.appendChild(cb);
    card.appendChild(selRow);
    var head = el('div', 'gm-report-head');
    head.appendChild(el('div', 'gm-report-name', (w.nickname || '(无昵称)') + ' · ' + (w.phone || '—')));
    head.appendChild(el('div', 'gm-report-badge', '命中：' + (w.word || '?')));
    card.appendChild(head);
    card.appendChild(el('div', 'gm-report-sub', '时间：' + (w.created_at ? w.created_at.replace('T', ' ').slice(0, 16) : '—')));
    card.appendChild(el('div', 'gm-report-line', '内容：' + (w.content || '')));
    var peerTxt = w.peer_type === 'group'
      ? ('群聊「' + (w.peer_name || '') + '」')
      : w.peer_type === 'user'
        ? ((w.peer_name || '') + ' · ' + (w.peer_phone || ''))
        : '（未知 / 未记录）';
    card.appendChild(el('div', 'gm-report-line', '接收方：' + peerTxt));

    // 管理员模式：可对发送违禁词者禁言 / 标记不禁言（全网隐藏）/ 忽略（仅自己隐藏）
    if (mode === 'admin' && w.user_id) {
      card.appendChild(buildMuteRow('word_warning', w.id, w.user_id));
      var acts = el('div', 'gm-report-acts');
      acts.appendChild(noMuteBtn('word_warning', w.id));
      acts.appendChild(ignoreBtn('word_warning', w.id));
      card.appendChild(acts);
    }
    return card;
  }

  // ---------- 违禁词记录：多选 + 批量禁言 / 不禁言 / 删除 ----------
  // 顺序执行任务数组（避免 Supabase thenable 的 Promise.all 陷阱）；全部完成回调 done，任一失败回调 fail 并停止
  function seqRun(tasks, done, fail) {
    var i = 0;
    function step() {
      if (i >= tasks.length) { if (done) done(); return; }
      var t = tasks[i++];
      t().then(step, fail);
    }
    step();
  }

  // 收集某面板当前勾选的记录：返回 { ids:[记录id], uids:[去重后的违规用户id], count:勾选数 }
  function collectCheckedWl(panel) {
    var listId = (panel === 'gm') ? 'gm-word-log-list' : 'admin-word-log-list';
    var list = $(listId);
    var ids = [], uids = [], count = 0;
    if (list) {
      var boxes = list.querySelectorAll('.wl-check');
      for (var i = 0; i < boxes.length; i++) {
        var b = boxes[i];
        if (!b.checked) continue;
        count++;
        var id = b.getAttribute('data-id');
        if (id) ids.push(id);
        var u = b.getAttribute('data-uid');
        if (u && uids.indexOf(u) < 0) uids.push(u);
      }
    }
    return { ids: ids, uids: uids, count: count };
  }

  // 绑定某面板的批量操作栏（全选 / 列表勾选变化计数 / 三个批量按钮）
  function bindWlBatch(panel) {
    var pre = (panel === 'gm') ? 'gm-wl' : 'admin-wl';
    var listId = (panel === 'gm') ? 'gm-word-log-list' : 'admin-word-log-list';
    var selAll = $(pre + '-selectall');
    var list = $(listId);
    if (selAll) selAll.addEventListener('change', function () {
      var boxes = list.querySelectorAll('.wl-check');
      for (var i = 0; i < boxes.length; i++) boxes[i].checked = this.checked;
      updateWlCount(panel);
    });
    if (list) list.addEventListener('change', function () { updateWlCount(panel); });
    var mute = $(pre + '-mute'); if (mute) mute.addEventListener('click', function () { batchWlMute(panel); });
    var nomute = $(pre + '-nomute'); if (nomute) nomute.addEventListener('click', function () { batchWlNoMute(panel); });
    var del = $(pre + '-del'); if (del) del.addEventListener('click', function () { batchWlDelete(panel); });
  }

  function reloadWl(panel) {
    if (panel === 'gm') openGmWordLogTab();
    else openAdminWordLog();
  }

  function updateWlCount(panel) {
    var sel = collectCheckedWl(panel);
    var pre = (panel === 'gm') ? 'gm-wl' : 'admin-wl';
    var c = $(pre + '-count');
    if (c) c.textContent = '已选 ' + sel.count + ' 项';
  }

  // 批量禁言：禁言每个去重后的违规用户，并把这些记录标记为「仅自己隐藏」（个人端，其他用户不变）
  function batchWlMute(panel) {
    var sel = collectCheckedWl(panel);
    if (!sel.ids.length) { toast('请先勾选要禁言的记录'); return; }
    var pre = (panel === 'gm') ? 'gm-wl' : 'admin-wl';
    var d = parseInt($(pre + '-days').value, 10) || 0;
    var h = parseInt($(pre + '-hours').value, 10) || 0;
    var m = parseInt($(pre + '-mins').value, 10) || 0;
    var total = d * 1440 + h * 60 + m;
    if (total < 1) { toast('请至少填写 1 分钟禁言时长'); return; }
    if (total > 28800) { toast('禁言时长上限为 20 天'); return; }
    if (!window.confirm('确认对选中的 ' + sel.ids.length + ' 条记录执行「禁言」？将禁言 ' + sel.uids.length + ' 名用户，并对所有管理员/开发者隐藏这些记录。')) return;
    var muteFn = (panel === 'gm')
      ? function (uid) { return sb.rpc('gm_mute_user', { p_pwd: gmPwd, p_user_id: uid, p_days: d, p_hours: h, p_minutes: m }); }
      : function (uid) { return sb.rpc('admin_mute_user', { p_user_id: uid, p_days: d, p_hours: h, p_minutes: m }); };
    var tasks = [];
    sel.uids.forEach(function (uid) { tasks.push(function () { return muteFn(uid); }); });
    // 仅「管理员」面板隐藏记录；GM 后台为留存日志，禁言但不隐藏，记录始终可见
    if (panel !== 'gm') {
      sel.ids.forEach(function (id) { tasks.push(function () { return sb.rpc('set_content_hide', { p_target_type: 'word_warning', p_target_id: id, p_kind: 'global' }); }); });
    }
    seqRun(tasks,
      function () {
        toast('已批量禁言 ' + sel.uids.length + ' 人' + (panel === 'gm' ? '（记录已留存）' : ('，并隐藏 ' + sel.ids.length + ' 条记录')));
        reloadWl(panel);
      },
      function (e) {
        var msg = (e && (e.message || '')) || '';
        if (/GM_AUTH_FAIL/.test(msg)) toast('口令已失效，请重新进入');
        else if (/ADMIN_FORBIDDEN/.test(msg)) onAdminRevoked();
        else toast('批量禁言失败：' + friendlyError(e));
      });
  }

  // 批量不禁言：把选中记录标记为「全局隐藏」（所有管理员都不可见，禁言动作对全员生效）
  function batchWlNoMute(panel) {
    var sel = collectCheckedWl(panel);
    if (!sel.ids.length) { toast('请先勾选记录'); return; }
    if (!window.confirm('确认对选中的 ' + sel.ids.length + ' 条记录标记为「不禁言」？将对所有管理员/开发者隐藏这些记录。')) return;
    var tasks = [];
    sel.ids.forEach(function (id) { tasks.push(function () { return sb.rpc('set_content_hide', { p_target_type: 'word_warning', p_target_id: id, p_kind: 'global' }); }); });
    seqRun(tasks,
      function () { toast('已标记 ' + sel.ids.length + ' 条为「不禁言」并隐藏'); reloadWl(panel); },
      function (e) {
        var msg = (e && (e.message || '')) || '';
        if (/GM_AUTH_FAIL/.test(msg)) toast('口令已失效');
        else if (/ADMIN_FORBIDDEN/.test(msg)) onAdminRevoked();
        else toast('操作失败：' + friendlyError(e));
      });
  }

  // 批量删除：个人端隐藏（仅自己不可见，其他用户不变），不再硬删
  function batchWlDelete(panel) {
    var sel = collectCheckedWl(panel);
    if (!sel.ids.length) { toast('请先勾选要隐藏的记录'); return; }
    if (!window.confirm('确认隐藏选中的 ' + sel.ids.length + ' 条违禁词记录？仅你自己不再显示，其他人仍可见。')) return;
    var tasks = sel.ids.map(function (id) {
      return function () { return sb.rpc('set_content_hide', { p_target_type: 'word_warning', p_target_id: id, p_kind: 'ignore' }); };
    });
    seqRun(tasks,
      function () { toast('已隐藏 ' + sel.ids.length + ' 条违禁词记录（仅你自己不可见）'); reloadWl(panel); },
      function (e) {
        var msg = (e && (e.message || '')) || '';
        if (/GM_AUTH_FAIL/.test(msg)) toast('口令已失效');
        else if (/ADMIN_FORBIDDEN/.test(msg)) onAdminRevoked();
        else toast('操作失败：' + friendlyError(e));
      });
  }

  // ---------- 用户举报：多选 + 批量禁言 / 不禁言 / 删除 ----------
  function collectCheckedUr() {
    var list = $('admin-userreport-list');
    var ids = [], uids = [], count = 0;
    if (list) {
      var boxes = list.querySelectorAll('.ur-check');
      for (var i = 0; i < boxes.length; i++) {
        var b = boxes[i];
        if (!b.checked) continue;
        count++;
        var id = b.getAttribute('data-id'); if (id) ids.push(id);
        var u = b.getAttribute('data-uid'); if (u && uids.indexOf(u) < 0) uids.push(u);
      }
    }
    return { ids: ids, uids: uids, count: count };
  }

  function updateUrCount() {
    var sel = collectCheckedUr();
    var c = $('admin-ur-count');
    if (c) c.textContent = '已选 ' + sel.count + ' 项';
  }

  function bindUrBatch() {
    var selAll = $('admin-ur-selectall');
    var list = $('admin-userreport-list');
    if (selAll) selAll.addEventListener('change', function () {
      var boxes = list.querySelectorAll('.ur-check');
      for (var i = 0; i < boxes.length; i++) boxes[i].checked = this.checked;
      updateUrCount();
    });
    if (list) list.addEventListener('change', function () { updateUrCount(); });
    var mute = $('admin-ur-mute');   if (mute)   mute.addEventListener('click', batchUrMute);
    var nomute = $('admin-ur-nomute'); if (nomute) nomute.addEventListener('click', batchUrNoMute);
    var del = $('admin-ur-del');     if (del)     del.addEventListener('click', batchUrDelete);
    var clr = $('admin-ur-clear');   if (clr)     clr.addEventListener('click', clearAllUserReports);
  }

  // 批量禁言：禁言每个去重后的「被举报用户」（仅 user 类），并把这些举报标记已处理
  function batchUrMute() {
    var sel = collectCheckedUr();
    if (!sel.ids.length) { toast('请先勾选要禁言的举报'); return; }
    var d = parseInt($('admin-ur-days').value, 10) || 0;
    var h = parseInt($('admin-ur-hours').value, 10) || 0;
    var m = parseInt($('admin-ur-mins').value, 10) || 0;
    var total = d * 1440 + h * 60 + m;
    if (total < 1) { toast('请至少填写 1 分钟禁言时长'); return; }
    if (total > 28800) { toast('禁言时长上限为 20 天'); return; }
    if (!window.confirm('确认对选中的 ' + sel.ids.length + ' 条举报执行「禁言」？将禁言 ' + sel.uids.length + ' 名被举报用户并标记处理。')) return;
    var tasks = [];
    sel.uids.forEach(function (uid) {
      tasks.push(function () { return sb.rpc('admin_mute_user', { p_user_id: uid, p_days: d, p_hours: h, p_minutes: m }); });
    });
    sel.ids.forEach(function (id) {
      tasks.push(function () { return sb.rpc('resolve_user_report', { p_report_id: id, p_handled: true }); });
    });
    seqRun(tasks,
      function () { toast('已禁言 ' + sel.uids.length + ' 人，并标记 ' + sel.ids.length + ' 条举报为已处理'); openUserReports(); loadAllUnread(); },
      function (e) {
        var msg = (e && (e.message || '')) || '';
        if (/ADMIN_FORBIDDEN/.test(msg)) onAdminRevoked();
        else toast('批量禁言失败：' + friendlyError(e));
      });
  }

  // 批量不禁言：把选中举报标记为已处理（不执行禁言）
  function batchUrNoMute() {
    var sel = collectCheckedUr();
    if (!sel.ids.length) { toast('请先勾选举报'); return; }
    if (!window.confirm('确认对选中的 ' + sel.ids.length + ' 条举报标记为「不禁言」（标记已处理，不执行禁言）？')) return;
    var tasks = [];
    sel.ids.forEach(function (id) {
      tasks.push(function () { return sb.rpc('resolve_user_report', { p_report_id: id, p_handled: true }); });
    });
    seqRun(tasks,
      function () { toast('已标记 ' + sel.ids.length + ' 条举报为已处理（不禁言）'); openUserReports(); loadAllUnread(); },
      function (e) {
        var msg = (e && (e.message || '')) || '';
        if (/ADMIN_FORBIDDEN/.test(msg)) onAdminRevoked();
        else toast('操作失败：' + friendlyError(e));
      });
  }

  // 批量删除：个人端隐藏，仅自己不可见，其他用户不变（一次性批量 RPC，避免记录多时卡住）
  function batchUrDelete() {
    var sel = collectCheckedUr();
    if (!sel.ids.length) { toast('请先勾选要隐藏的举报'); return; }
    if (!window.confirm('确认隐藏选中的 ' + sel.ids.length + ' 条用户举报？仅你自己不再显示，其他人仍可见。')) return;
    var btn = $('admin-ur-del');
    if (btn) { btn.disabled = true; btn.textContent = '隐藏中…'; }
    sb.rpc('admin_hide_user_reports', { p_ids: sel.ids })
      .then(function (r) {
        if (r.error) throw r.error;
        toast('已隐藏 ' + sel.ids.length + ' 条用户举报（仅你自己不可见）');
        openUserReports(); loadAllUnread();
      })
      .catch(function (e) {
        var msg = (e && (e.message || '')) || '';
        if (/ADMIN_FORBIDDEN/.test(msg)) onAdminRevoked();
        else toast('删除失败：' + friendlyError(e));
      })
      .then(function () {
        if (btn) { btn.disabled = false; btn.textContent = '批量删除'; }
      });
  }

  // 清空全部：个人端隐藏所有用户举报（仅自己不可见，其他人仍可见）
  // 2026-08-06 改为调用一次性 RPC admin_clear_user_reports()，不再逐条串行 set_content_hide，避免记录多时卡住。
  function clearAllUserReports() {
    var list = $('admin-userreport-list');
    var ids = [];
    if (list) {
      var boxes = list.querySelectorAll('.ur-check');
      for (var i = 0; i < boxes.length; i++) {
        var id = boxes[i].getAttribute('data-id');
        if (id) ids.push(id);
      }
    }
    if (!ids.length) { toast('当前没有可隐藏的举报'); return; }
    if (!window.confirm('⚠️ 确认隐藏【全部】用户举报（共 ' + ids.length + ' 条）？\n仅你本人不再显示，其他人仍可见，GM 后台记录永不删除。')) return;
    if (!window.confirm('再次确认：仅对自己隐藏全部用户举报？此操作不影响其他管理员/开发者。')) return;
    var btn = $('admin-ur-clear');
    if (btn) { btn.disabled = true; btn.textContent = '清空中…'; }
    sb.rpc('admin_clear_user_reports')
      .then(function (r) {
        if (r.error) throw r.error;
        toast('已隐藏全部用户举报（' + ids.length + ' 条，仅你自己不可见）');
        openUserReports(); loadAllUnread();
      })
      .catch(function (e) {
        var msg = (e && (e.message || '')) || '';
        if (/ADMIN_FORBIDDEN/.test(msg)) onAdminRevoked();
        else toast('清空失败：' + friendlyError(e));
      })
      .then(function () {
        if (btn) { btn.disabled = false; btn.textContent = '清空全部'; }
      });
  }

  function gmSearchGroups() {
    var q = $('gm-group-search-input').value.trim();
    var box = $('gm-group-results');
    box.innerHTML = '<div class="gm-empty">搜索中…</div>';
    $('gm-group-detail').hidden = true;
    $('gm-group-detail').innerHTML = '';
    sb.rpc('gm_search_groups', { p_pwd: gmPwd, p_query: q })
      .then(function (r) {
        if (r.error) throw r.error;
        var rows = r.data || [];
        if (!rows.length) { box.innerHTML = '<div class="gm-empty">未找到匹配群聊</div>'; return; }
        box.innerHTML = '';
        rows.forEach(function (g) {
          var card = el('div', 'gm-user');
          var main = el('div', 'gm-user-main');
          var av = el('div', 'avatar sm');
          av.textContent = initialOf(g.name);
          av.style.background = '#7f77dd';
          var info = el('div', 'gm-user-info');
          info.appendChild(el('div', 'gm-user-name', g.name || '(未命名群)'));
          info.appendChild(el('div', 'gm-user-phone', '群主：' + (g.owner_nickname || '?') + ' · ' + (g.member_count || 0) + ' 人'));
          if (g.remark) info.appendChild(el('div', 'gm-user-phone', '备注：' + g.remark));
          main.appendChild(av); main.appendChild(info);
          var btn = el('button', 'btn-mini', '管理');
          btn.type = 'button';
          btn.onclick = function () { gmLoadGroupDetail(g.group_id, g.name); };
          var chatBtn = el('button', 'btn-mini', '聊天');
          chatBtn.type = 'button';
          if (state.gm2Role === 'subdev') { chatBtn.hidden = true; chatBtn.style.display = 'none'; }   // 次级开发者不可看聊天记录
          chatBtn.onclick = function () { gmOpenGroupChat(g.group_id, g.name, null); };
          card.appendChild(main); card.appendChild(btn); card.appendChild(chatBtn);
          box.appendChild(card);
        });
      })
      .catch(function (e) {
        var m = (e && (e.message || '')) || '';
        if (/GM_AUTH_FAIL/.test(m)) box.innerHTML = '<div class="gm-empty">口令已失效，请重新进入</div>';
        else box.innerHTML = '<div class="gm-empty">搜索失败：' + friendlyError(e) + '</div>';
      });
  }

  function gmLoadGroupDetail(gid, gname) {
    gmGroupCurrent = { gid: gid, name: gname };
    var box = $('gm-group-detail');
    box.hidden = false;
    box.innerHTML = '<div class="gm-loading">加载中…</div>';
    sb.rpc('gm_list_group_members', { p_pwd: gmPwd, p_group_id: gid })
      .then(function (r) {
        if (r.error) throw r.error;
        renderGmGroupDetail(gid, gname, r.data || []);
      })
      .catch(function (e) {
        var m = (e && (e.message || '')) || '';
        if (/GM_AUTH_FAIL/.test(m)) box.innerHTML = '<div class="gm-empty">口令已失效，请重新进入</div>';
        else box.innerHTML = '<div class="gm-empty">加载失败：' + friendlyError(e) + '</div>';
      });
  }

  function renderGmGroupDetail(gid, gname, members) {
    var box = $('gm-group-detail');
    box.innerHTML = '';

    var head = el('div', 'gm-detail-head');
    head.appendChild(el('div', 'gm-detail-name', (gname || '(未命名群)') + '  ·  ' + members.length + ' 人'));
    var delBtn = el('button', 'btn-danger', '解散群聊');
    delBtn.type = 'button';
    delBtn.onclick = function () { gmGmDissolveGroup(gid, gname); };
    head.appendChild(delBtn);
    var chatBtn = el('button', 'btn-mini', '聊天');
    chatBtn.type = 'button';
    if (state.gm2Role === 'subdev') { chatBtn.hidden = true; chatBtn.style.display = 'none'; }
    chatBtn.onclick = function () { gmOpenGroupChat(gid, gname, null); };
    head.appendChild(chatBtn);
    box.appendChild(head);

    box.appendChild(el('div', 'gm-subtitle', '群成员（' + members.length + '）· 含在线状态'));
    if (!members.length) box.appendChild(el('div', 'gm-empty', '无成员'));
    members.forEach(function (m) {
      var row = el('div', 'gm-row');
      var main = el('div', 'gm-user-main');
      var av = el('div', 'avatar sm');
      av.textContent = initialOf(m.nickname || m.phone);
      av.style.background = colorOf(m.nickname || m.phone);
      var old = av.querySelector('.online-dot'); domRemove(old);
      var dot = el('span', 'online-dot');
      dot.classList.add(onlineFromIso(m.last_active) ? 'online' : 'offline');
      av.appendChild(dot);
      var info = el('div', 'gm-user-info');
      info.appendChild(el('div', 'gm-user-name', (m.nickname || '(无昵称)') + (m.is_owner ? '（群主）' : (m.is_admin ? '（管理员）' : ''))));
      info.appendChild(el('div', 'gm-user-phone', (m.phone || '') + ' · ' + onlineText(m.last_active)));
      main.appendChild(av); main.appendChild(info);
      row.appendChild(main);

      var acts = el('div', 'gm-row-acts');
      if (!m.is_owner) {
        var ownerBtn = el('button', 'btn-mini', '设为群主');
        ownerBtn.type = 'button';
        ownerBtn.onclick = function () { gmGmSetOwner(gid, m.user_id, m.nickname); };
        acts.appendChild(ownerBtn);
        // v286：GM 可直接授予 / 剥夺群管理员
        var admBtn = el('button', 'btn-mini', m.is_admin ? '取消管理员' : '设为管理员');
        admBtn.type = 'button';
        admBtn.onclick = function () { gmGmSetAdmin(gid, m.user_id, m.nickname, !m.is_admin); };
        acts.appendChild(admBtn);
      }
      var rmBtn = el('button', 'btn-mini gm-danger', '移除');
      rmBtn.type = 'button';
      rmBtn.onclick = function () { gmGmRemoveMember(gid, m.user_id, m.nickname); };
      acts.appendChild(rmBtn);
      row.appendChild(acts);
      box.appendChild(row);
    });
  }

  function gmGmSetOwner(gid, uid, name) {
    if (!window.confirm('确认将群主转让给「' + (name || uid) + '」？原群主将降为普通成员。')) return;
    sb.rpc('gm_set_group_owner', { p_pwd: gmPwd, p_group_id: gid, p_new_owner_id: uid })
      .then(function (r) { if (r.error) throw r.error; toast('已转让群主'); gmLoadGroupDetail(gid, (gmGroupCurrent && gmGroupCurrent.name) || ''); })
      .catch(function (e) { toast('操作失败：' + friendlyError(e)); });
  }

  // v286：GM 授予 / 剥夺群管理员（走 GM 口令，不受「仅群主」限制）
  function gmGmSetAdmin(gid, uid, name, makeAdmin) {
    var tip = makeAdmin
      ? '将「' + (name || uid) + '」设为群管理员？'
      : '取消「' + (name || uid) + '」的群管理员？';
    if (!window.confirm(tip)) return;
    sb.rpc('gm_set_group_admin', { p_pwd: gmPwd, p_group_id: gid, p_user_id: uid, p_is_admin: makeAdmin })
      .then(function (r) {
        if (r.error) throw r.error;
        toast(makeAdmin ? '已设为管理员' : '已取消管理员');
        gmLoadGroupDetail(gid, (gmGroupCurrent && gmGroupCurrent.name) || '');
      })
      .catch(function (e) {
        var msg = (e && e.message) || '';
        if (/gm_set_group_admin|does not exist|PGRST202/i.test(msg)) {
          toast('需先在 Supabase 执行 20260914_group_admin.sql');
          return;
        }
        toast('操作失败：' + friendlyError(e));
      });
  }

  function gmGmRemoveMember(gid, uid, name) {
    if (!window.confirm('确认将「' + (name || uid) + '」移出该群？')) return;
    sb.rpc('gm_remove_group_member', { p_pwd: gmPwd, p_group_id: gid, p_user_id: uid })
      .then(function (r) { if (r.error) throw r.error; toast('已移除成员'); gmLoadGroupDetail(gid, (gmGroupCurrent && gmGroupCurrent.name) || ''); })
      .catch(function (e) { toast('操作失败：' + friendlyError(e)); });
  }

  function gmGmDissolveGroup(gid, gname) {
    if (!window.confirm('确认解散群聊「' + (gname || gid) + '」？该群所有成员与消息将一并删除。')) return;
    sb.rpc('gm_force_delete_group', { p_pwd: gmPwd, p_group_id: gid })
      .then(function (r) {
        if (r.error) throw r.error;
        toast('已解散群聊：' + (gname || ''));
        $('gm-group-detail').hidden = true;
        $('gm-group-detail').innerHTML = '';
        gmSearchGroups();
      })
      .catch(function (e) { toast('解散失败：' + friendlyError(e)); });
  }

  // ---------- GM 聊天记录查看器 ----------
  var gmChatReload = null;   // 当前会话重载函数（供「刷新」按钮复用）

  function gmOpenChat(title, loader) {
    // v293：次级开发者不可查看聊天记录（后端 gm_check_admin 同步强制）
    if (state.gm2Role === 'subdev') { toast('次级开发者无权查看聊天记录'); return; }
    gmChatReload = loader;
    $('gm-chat-title').textContent = title || '聊天记录';
    var body = $('gm-chat-body');
    body.innerHTML = '<div class="gm-empty">加载中…</div>';
    $('gm-chat-viewer').classList.add('open');
    loader();
  }

  function gmCloseChat() {
    $('gm-chat-viewer').classList.remove('open');
    gmChatReload = null;
  }

  // 用已有的 lightbox 看大图 / 播视频（lightbox 为全局已实现弹层，避免重复造轮子）
  function openGmMedia(url, isVid) {
    if (typeof openReportPreview === 'function') { openReportPreview(url, isVid); return; }
    var lb = $('lightbox'), im = $('lightbox-img'), vv = $('lightbox-video');
    if (!lb) return;
    if (isVid) { im.hidden = true; vv.hidden = false; vv.src = url; vv.play().catch(function () {}); }
    else { vv.hidden = true; im.hidden = false; im.src = url; }
    lb.classList.add('open');
  }

  // 渲染单条消息（GM 视角：不隐藏撤回/删除/违禁词，仅加标注）
  function renderGmMessage(m, ctx) {
    var out = !!(ctx && m.sender_id && m.sender_id === ctx.selfUid);
    var wrap = el('div', 'gm-msg ' + (out ? 'out' : 'in'));

    // 群聊显示发送者昵称
    if (ctx && ctx.showSender && m.sender_name) {
      wrap.appendChild(el('div', 'gm-msg-sender', m.sender_name || '成员'));
    }

    var bubble;
    if (m.kind === 'text') {
      bubble = el('div', 'gm-msg-bubble');
      bubble.appendChild(renderTextWithLinks(m.content || ''));
    } else if (m.kind === 'image') {
      bubble = el('div', 'gm-msg-bubble gm-msg-media');
      var img = document.createElement('img');
      img.alt = m.file_name || '图片';
      bubble.appendChild(img);
      signedUrl(m.file_path).then(function (u) {
        if (!u) return;
        img.src = u;
        img.onclick = function () { openGmMedia(u, false); };
      });
    } else if (m.kind === 'video' || isVideoFile(m)) {
      bubble = el('div', 'gm-msg-bubble gm-msg-media');
      var vid = document.createElement('video');
      vid.controls = true; vid.preload = 'metadata'; vid.playsInline = true;
      bubble.appendChild(vid);
      signedUrl(m.file_path).then(function (u) {
        if (!u) return;
        vid.src = u;
        vid.onclick = function (e) { e.stopPropagation(); };
        bubble.onclick = function () { openGmMedia(u, true); };
      });
    } else {
      bubble = el('div', 'gm-msg-bubble');
      var a = document.createElement('a');
      a.className = 'gm-file-card';
      a.target = '_blank'; a.rel = 'noopener';
      var ext = (m.file_name || '').split('.').pop() || 'file';
      a.appendChild(el('div', 'gm-file-icon', ext.slice(0, 4)));
      var meta = el('div', 'gm-file-meta');
      meta.appendChild(el('div', 'gm-file-name', m.file_name || '文件'));
      meta.appendChild(el('div', 'gm-file-size', fmtSize(m.file_size)));
      a.appendChild(meta);
      bubble.appendChild(a);
      signedUrl(m.file_path).then(function (u) { if (u) { a.href = u; a.download = m.file_name || ''; } });
    }
    wrap.appendChild(bubble);

    if (m.recalled) {
      // GM 视角：撤回消息仍显示正文，并追加「已撤回」标注
      wrap.appendChild(el('div', 'gm-chat-note', '（已撤回）'));
    }

    // 异常状态标注（被删除本端 / 命中违禁词）——GM 仍可看到正文，仅追加提示
    // deleted_by 在 D1 里是 TEXT，RPC 返回原始字符串（如 "[]"），需先解析成数组再取 length，
    // 否则 "[]".length===2 会误报「已被 2 人删除」。
    var _del = m.deleted_by;
    if (typeof _del === 'string') { try { _del = JSON.parse(_del); } catch (e) { _del = []; } }
    if (_del && _del.length) {
      wrap.appendChild(el('div', 'gm-chat-note warn', '已被 ' + _del.length + ' 人删除（本端删除，GM 仍可见）'));
    }
    if (m.hidden_forbidden) {
      wrap.appendChild(el('div', 'gm-chat-note danger', '命中违禁词（已对普通用户隐藏，GM 仍可见）'));
    }

    wrap.appendChild(el('div', 'gm-msg-time', fmtTime(m.created_at)));
    return wrap;
  }

  function gmRenderChatList(rows, ctx) {
    var body = $('gm-chat-body');
    body.innerHTML = '';
    if (!rows || !rows.length) { body.appendChild(el('div', 'gm-empty', '暂无聊天记录')); return; }
    var lastDay = '';
    rows.forEach(function (m) {
      var dk = dayKey(m.created_at);
      if (dk && dk !== lastDay) {
        lastDay = dk;
        body.appendChild(el('div', 'gm-chat-date-divider', dayLabel(m.created_at)));
      }
      var node = renderGmMessage(m, ctx);
      if (node) body.appendChild(node);
    });
    body.scrollTop = body.scrollHeight;
  }

  // 群聊聊天记录：绕过本端删除 / 撤回 / 违禁词隐藏
  function gmOpenGroupChat(gid, gname, selfUid) {
    var ctx = { showSender: true, selfUid: selfUid || null };
    gmOpenChat((gname || '群聊') + ' · 聊天记录', function () {
      sb.rpc('gm_get_group_messages', { p_pwd: gmPwd, p_group_id: gid })
        .then(function (r) {
          if (r.error) throw r.error;
          gmRenderChatList(r.data || [], ctx);
        })
        .catch(function (e) {
          $('gm-chat-body').innerHTML = '<div class="gm-empty">加载失败：' + friendlyError(e) + '</div>';
        });
    });
  }

  // 两人私聊记录：绕过本端删除 / 撤回 / 违禁词隐藏
  function gmOpenDmChat(userA, userB, name) {
    var ctx = { showSender: false, selfUid: userA };
    gmOpenChat((name || '私聊') + ' · 聊天记录', function () {
      sb.rpc('gm_get_dm_messages', { p_pwd: gmPwd, p_user_a: userA, p_user_b: userB })
        .then(function (r) {
          if (r.error) throw r.error;
          gmRenderChatList(r.data || [], ctx);
        })
        .catch(function (e) {
          $('gm-chat-body').innerHTML = '<div class="gm-empty">加载失败：' + friendlyError(e) + '</div>';
        });
    });
  }

  // ---------- 称号管理（GM 后台） ----------
  function gmSwitchTab(tab) {
    state.gmCurrentTab = tab;
    var map = { users: 'gm-users', reports: 'gm-reports', userreports: 'gm-userreports', titles: 'gm-titles', groups: 'gm-groups', appeals: 'gm-appeals', feedback: 'gm-feedback', wordlog: 'gm-word-log', bonds: 'gm-bonds' };
    ['users', 'reports', 'userreports', 'titles', 'groups', 'appeals', 'feedback', 'wordlog', 'bonds'].forEach(function (k) {
      var b = $('gm-tab-' + k); if (b) b.classList.toggle('active', k === tab);
      var p = $(map[k]); if (p) p.hidden = (k !== tab);
    });
    if (tab === 'titles') { stopGmPolling(); openTitleTab(); }
    else if (tab === 'users') { stopGmPolling(); gmSearch(); }
    else if (tab === 'reports') { openReportsTab(); startGmPolling(); }
    else if (tab === 'userreports') { openGmUserReportsTab(); startGmPolling(); }
    else if (tab === 'groups') { stopGmPolling(); openGmGroupsTab(); }
    else if (tab === 'appeals') { openGmAppealsTab(); startGmPolling(); }
    else if (tab === 'feedback') { openGmFeedbackTab(); gmFeedbackBadge(); stopGmPolling(); }
    else if (tab === 'wordlog') { openGmWordLogTab(); startGmPolling(); }
    else if (tab === 'bonds') { stopGmPolling(); openGmBondsTab(); }
    else { stopGmPolling(); }
  }

  // 自动刷新当前打开的 GM 看板（轮询 / 每日 00:00 兜底）
  // 注意：问题反馈改为手动刷新，不参与自动轮询与兜底刷新
  function refreshGmCurrentTab(silent) {
    if (state.gmPanelOpen !== true) return;
    var tab = state.gmCurrentTab;
    if (tab === 'reports') openReportsTab(silent);
    else if (tab === 'userreports') openGmUserReportsTab(silent);
    else if (tab === 'wordlog') openGmWordLogTab(silent);
    else if (tab === 'appeals') openGmAppealsTab(silent);
    else if (tab === 'feedback') { /* 手动刷新，不自动刷新 */ }
  }

  // GM 看板轮询：每 5 秒静默刷新当前 tab（页面隐藏时跳过）
  function startGmPolling() {
    stopGmPolling();
    if (state.gmPanelOpen !== true) return;
    state.gmPollTimer = setInterval(function () {
      if (document.hidden) return;
      refreshGmCurrentTab(true);
    }, 5000);
  }

  function stopGmPolling() {
    if (state.gmPollTimer) { clearInterval(state.gmPollTimer); state.gmPollTimer = null; }
  }

  function scheduleDailyRefresh() {
    if (state.dailyTimer) { clearTimeout(state.dailyTimer); state.dailyTimer = null; }
    if (state.dailyInterval) { clearInterval(state.dailyInterval); state.dailyInterval = null; }
    var now = new Date();
    // 下一个自然日 00:00（today 24:00 = tomorrow 00:00）
    var next = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 24, 0, 0, 0);
    var ms = next - now;
    if (ms < 1000) ms = 1000;
    state.dailyTimer = setTimeout(function () {
      refreshGmCurrentTab();
      state.dailyInterval = setInterval(refreshGmCurrentTab, 24 * 3600 * 1000);
    }, ms);
  }

  // 渲染单条违规上报卡片（GM 后台与「管理员」面板共用）
  // mode: 'gm' | 'admin' —— admin 模式额外带「禁言（最高 20 天）」操作
  function renderReportCard(rep, mode) {
    var card = el('div', 'gm-report');
    var head = el('div', 'gm-report-head');
    var name = el('div', 'gm-report-name', (rep.nickname || '(无昵称)') + '  ·  ' + (rep.phone || ''));
    if (mode === 'gm') {
      name.style.cursor = 'pointer';
      name.title = '点击查看该用户';
      name.onclick = function () { gmLoadDetail(rep.user_id, rep.nickname, rep.phone, null, null); };
    }
    var badge = el('div', 'gm-report-badge' + (rep.handled ? ' done' : ''), rep.handled ? '已处理' : '待处理');
    head.appendChild(name); head.appendChild(badge);
    card.appendChild(head);
    card.appendChild(el('div', 'gm-report-sub',
      '本周（' + rep.week_start + ' 起）触发违禁词 ' + rep.warn_count + ' 次 · 上报 ' + fmtTime(rep.reported_at)));

    // —— 明细：发送的信息 / 接收方 / 接收方近期是否触发违禁词 ——
    var content = rep.last_content || '（无内容记录）';
    card.appendChild(el('div', 'gm-report-line', '发送的信息：' + content));

    var peerTxt;
    if (!rep.last_peer_id) peerTxt = '（未知接收方）';
    else if (rep.last_peer_type === 'group') peerTxt = (rep.last_peer_name || '群聊') + '（群）';
    else peerTxt = (rep.last_peer_name || '用户') + (rep.last_peer_phone ? '（' + rep.last_peer_phone + '）' : '（用户）');
    card.appendChild(el('div', 'gm-report-line', '接收方：' + peerTxt));

    var recentTxt;
    if (rep.last_peer_type === 'group') recentTxt = '（群消息，不适用）';
    else if (rep.peer_recent_warn === true) recentTxt = '是（近 7 天 ' + (rep.peer_warn_count || 0) + ' 次）';
    else if (rep.peer_recent_warn === false) recentTxt = '否';
    else recentTxt = '未知';
    card.appendChild(el('div', 'gm-report-line', '接收方近期是否触发违禁词：' + recentTxt));

    // —— GM 模式：标记处理 / 撤销处理（翻转 forbidden_reports.handled）——
    //    admin 模式通过 set_content_hide 隐藏来表达「处理」，此处 GM 用专属 RPC 维护 handled 状态
    if (mode === 'gm') {
      var rActs = el('div', 'gm-report-acts');
      var rBtn = el('button', 'btn-mini' + (rep.handled ? ' gm-danger' : ''), rep.handled ? '撤销处理' : '标记处理');
      rBtn.type = 'button';
      rBtn.onclick = function () {
        sb.rpc('gm_resolve_report', { p_pwd: gmPwd, p_report_id: rep.id, p_handled: !rep.handled })
          .then(function (r) { if (r.error) throw r.error; rep.handled = !rep.handled; renderGmReports(); })
          .catch(function (e) { toast('操作失败：' + friendlyError(e)); });
      };
      rActs.appendChild(rBtn);
      card.appendChild(rActs);
    }

    // —— 管理员模式：禁言 / 不禁言（选择后全网隐藏）+ 忽略（仅自己隐藏）——
    if (mode === 'admin') {
      card.appendChild(buildMuteRow('forbidden_report', rep.id, rep.user_id));
      var acts = el('div', 'gm-report-acts');
      acts.appendChild(noMuteBtn('forbidden_report', rep.id));
      acts.appendChild(ignoreBtn('forbidden_report', rep.id));
      card.appendChild(acts);
    }

    return card;
  }

  // GM 后台「违规上报」列表（留存、可搜索、不可删除）
  function openReportsTab(silent) {
    var box = $('gm-report-list');
    if (box && !silent) box.innerHTML = '<div class="gm-loading">加载中…</div>';
    sb.rpc('gm_list_reports', { p_pwd: gmPwd })
      .then(function (r) {
        if (r.error) throw r.error;
        state.gmReportsAll = r.data || [];
        renderGmReports();
      })
      .catch(function (e) {
        var m = (e && (e.message || '')) || '';
        var box2 = $('gm-report-list');
        if (!box2) return;
        box2.innerHTML = /GM_AUTH_FAIL/.test(m)
          ? '<div class="gm-empty">口令已失效，请重新进入</div>'
          : '<div class="gm-empty">加载失败：' + friendlyError(e) + '</div>';
      });
  }

  function renderGmReports() {
    var box = $('gm-report-list');
    if (!box) return;
    var kw = ((($('gm-report-search') && $('gm-report-search').value) || '').trim().toLowerCase());
    var rows = state.gmReportsAll || [];
    if (kw) {
      rows = rows.filter(function (rep) {
        var fields = [rep.nickname, rep.phone, rep.last_content, rep.last_peer_name];
        return fields.some(function (f) { return (f || '').toLowerCase().indexOf(kw) >= 0; });
      });
    }
    box.innerHTML = '';
    if (!rows.length) { box.innerHTML = '<div class="gm-empty">' + (kw ? '无匹配结果' : '暂无违规上报') + '</div>'; return; }
    rows.forEach(function (rep) { box.appendChild(renderReportCard(rep, 'gm')); });
  }

  // ============================================================
  //  「管理员」称号体系：侧边栏「违禁接收」入口 + 无口令管理面板
  // ============================================================
  function refreshAdminStatus() {
    if (!state.uid) return Promise.resolve();
    // 这里直接查 user_titles（不依赖 get_profiles_titles 的新增列），
    // 因此即便 admin_dual_title / dev_title 两个迁移还没执行，
    // 「自己」的开发者/管理员徽标也能正常显示（他人的仍需新 SQL）。
    return sb.from('user_titles')
      .select('title_id, titles(id,name,frame_color,frame_style)')
      .eq('user_id', state.uid)
      .then(function (r) {
        if (r.error) return Promise.resolve();
        var rows = (r.data || []).map(function (x) { return x.titles; }).filter(Boolean);
        var names = rows.map(function (t) { return (t.name || '').trim(); }).filter(Boolean);
        state.ownedTitles = names;
        // 开发者拥有管理员全部权限与能力：开发者同样视为管理员（违禁接收入口/面板对开发者开放）
        state.isAdmin = names.indexOf('管理员') >= 0 || isDevTitleNameIn(names);
        state.isDev = isDevTitleNameIn(names);   // v289：次级开发者同权
        // 「管理员」称号专属标记（公告/撤销规则只针对「管理员」称号，不含纯开发者）
        state.hasAdminTitle = names.indexOf('管理员') >= 0;
        updateAdminCard();
        // 启动管理后台四大板块未读数轮询（tab 与侧边栏入口的数字提示）
        if (state.isAdmin) { startWordLogUnreadPoller(); loadAllUnread(); }
        else { stopWordLogUnreadPoller(); clearAllUnreadBadges(); }

        // 兜底回填自己的强制称号槽位，保证右上角一定能看到徽标
        function pick(n) {
          var hit = null;
          rows.forEach(function (t) { if (!hit && (t.name || '').trim() === n) hit = t; });
          return hit;
        }
        var adminRow = pick('管理员');
        var devRow   = pick('开发者') || pick('次级开发者');   // v289
        state.titlesMap = state.titlesMap || {};
        var slot = state.titlesMap[state.uid] || { primary: null, primary2: null, admin: null, dev: null };
        slot.admin = adminRow ? {
          titleId: adminRow.id,
          titleName: adminRow.name,
          frameColor: adminRow.frame_color || '#f5511e',
          frameStyle: adminRow.frame_style || 'solid'
        } : null;
        state.devTitleRow = devRow;
        // 隐藏开关只影响「展示」：隐藏时不填开发者槽位，
        // 权限仍由 state.isDev / 后端 is_admin_user() 判定，完全不受影响。
        slot.dev = (devRow && !state.hideDevTitle) ? {
          titleId: devRow.id,
          titleName: devRow.name,
          frameColor: devRow.frame_color || '#7c4dff',
          frameStyle: 'dev'
        } : null;
        // 同时清理可能错误戴在自选槽位的开发者称号，确保隐藏彻底
        if (state.hideDevTitle) {
          if (isDevSlot(slot.primary)) slot.primary = null;
          if (isDevSlot(slot.primary2)) slot.primary2 = null;
        }
        // 自选称号若已不在拥有列表中（例如触发违禁词被撤销），立即摘下并前移，
        // 否则徽标/头像框要等刷新页面才消失。
        var ownedIds = {};
        rows.forEach(function (t) { if (t && t.id) ownedIds[t.id] = 1; });
        var keep = [];
        [slot.primary, slot.primary2].forEach(function (x) {
          if (x && x.titleId && ownedIds[x.titleId]) keep.push(x);
        });
        slot.primary  = keep[0] || null;
        slot.primary2 = keep[1] || null;
        state.titlesMap[state.uid] = slot;
        // 记录强制称号的真实 id，后续 loadMyTitles 用 id 匹配更稳（避免名称隐藏字符问题）
        state.adminTitleId = adminRow ? adminRow.id : null;
        state.devTitleId   = devRow   ? devRow.id   : null;
        // 等 loadHideDevPref 确认完最新开关状态后再最终渲染，
        // 避免先用 loadProfile 里的旧值把徽标画出来再闪烁消失。
        return loadHideDevPref().then(function () {
          applySelfTitle();
          // 获得「管理员」称号后首次登录：显示管理员公告（被撤销后重新获得会再次提示）
          syncAdminAnnounceState();
        });
      })
      .catch(function () {});
  }

  // 读取「隐藏开发者称号」开关（后端列不存在时静默按「未隐藏」处理）
  function loadHideDevPref() {
    if (!state.uid || !state.isDev) return Promise.resolve();
    return sb.from('profiles')
      .select('hide_dev_title')
      .eq('id', state.uid)
      .limit(1)
      .then(function (r) {
        if (r.error || !r.data || !r.data.length) return;
        state.hideDevTitle = !!r.data[0].hide_dev_title;
        if (!state.devHiddenMap) state.devHiddenMap = {};
        state.devHiddenMap[state.uid] = state.hideDevTitle;
        //  always re-apply，避免其它流程先把 dev 槽位写错
        applyDevSlot();
      })
      .catch(function () {});
  }

  // 按当前隐藏开关重算自己的开发者展示槽位并即时重绘（不触碰任何权限字段）
  function applyDevSlot() {
    if (!state.uid) return;
    if (!state.devHiddenMap) state.devHiddenMap = {};
    state.devHiddenMap[state.uid] = !!state.hideDevTitle;
    state.titlesMap = state.titlesMap || {};
    var slot = state.titlesMap[state.uid] || { primary: null, primary2: null, admin: null, dev: null };
    var d = state.devTitleRow;
    slot.dev = (d && !state.hideDevTitle) ? {
      titleId: d.id,
      titleName: d.name,
      frameColor: d.frame_color || '#7c4dff',
      frameStyle: 'dev'
    } : null;
    // 同步清理自选槽位里的开发者称号，防止隐藏后仍通过自选槽展示
    if (state.hideDevTitle) {
      if (isDevSlot(slot.primary)) slot.primary = null;
      if (isDevSlot(slot.primary2)) slot.primary2 = null;
    }
    state.titlesMap[state.uid] = slot;
    applySelfTitle();
    if (typeof renderConversations === 'function') renderConversations();
  }

  // 开发者本人切换「隐藏称号」（管理员称号不提供此开关）
  function toggleHideDevTitle(hide) {
    sb.rpc('set_hide_dev_title', { p_hide: !!hide })
      .then(function (r) {
        if (r.error) throw r.error;
        state.hideDevTitle = !!hide;
        if (!state.devHiddenMap) state.devHiddenMap = {};
        state.devHiddenMap[state.uid] = state.hideDevTitle;
        applyDevSlot();
        toast(hide ? '已隐藏「开发者」称号，其他人将看不到（权限不变）'
                   : '已取消隐藏，「开发者」称号重新展示');
        loadMyTitles();
      })
      .catch(function (e) {
        var msg = (e && e.message === 'NOT_DEV') ? '你不是开发者' : friendlyError(e);
        toast('操作失败：' + msg);
      });
  }

  function updateAdminCard() {
    // 侧边栏「违禁接收」入口（搜索框上方），仅管理员 / 开发者可见
    var btn = $('admin-violation-open');
    if (btn) btn.hidden = !state.isAdmin;
  }

  // 统一的小红点渲染：n<=0 隐藏，>99 显示 99+
  function paintBadge(id, n) {
    var b = $(id);
    if (!b) return;
    if (!n || n <= 0) {
      b.textContent = '';
      b.classList.remove('show');
    } else {
      b.textContent = n > 99 ? '99+' : String(n);
      b.classList.add('show');
    }
  }

  /* ---------------------------------------------------------------------
     管理后台四大板块统一「未读 + 实时提示」模块
     key 同时用作 adminTabCurrent 的取值，便于「当前正打开该 tab 就自动刷新列表」
     --------------------------------------------------------------------- */
  var UNREAD_KINDS = [
    { key: 'wordlog',     badge: 'admin-tab-wordlog-badge',     table: 'word_warnings',
      count: 'admin_count_word_log_unread',    mark: 'admin_mark_word_log_read_all',    label: '违禁词记录' },
    { key: 'userreports', badge: 'admin-tab-userreports-badge', table: 'user_reports',
      count: 'admin_count_user_report_unread', mark: 'admin_mark_user_report_read_all', label: '用户举报' },
    { key: 'reports',     badge: 'admin-tab-reports-badge',     table: 'forbidden_reports',
      count: 'admin_count_report_unread',      mark: 'admin_mark_report_read_all',      label: '违规上报' },
    { key: 'appeals',     badge: 'admin-tab-appeals-badge',     table: 'mute_appeals',
      count: 'admin_count_appeal_unread',      mark: 'admin_mark_appeal_read_all',      label: '禁言申诉' }
  ];

  function unreadKind(key) {
    for (var i = 0; i < UNREAD_KINDS.length; i++) {
      if (UNREAD_KINDS[i].key === key) return UNREAD_KINDS[i];
    }
    return null;
  }

  function unreadKindByTable(tbl) {
    for (var i = 0; i < UNREAD_KINDS.length; i++) {
      if (UNREAD_KINDS[i].table === tbl) return UNREAD_KINDS[i];
    }
    return null;
  }

  // 侧边栏「违禁接收」蓝色入口：显示四大板块未读总数
  function updateSideViolationBadge() {
    if (!state.unreadMap) state.unreadMap = {};
    var total = 0;
    for (var i = 0; i < UNREAD_KINDS.length; i++) {
      total += (state.unreadMap[UNREAD_KINDS[i].key] || 0);
    }
    paintBadge('admin-violation-badge', total);
  }

  // 写入某板块未读数：更新 tab 红点 + 侧边栏总数
  function paintUnread(key, n) {
    var k = unreadKind(key);
    if (!k) return;
    if (!state.unreadMap) state.unreadMap = {};
    state.unreadMap[key] = n || 0;
    paintBadge(k.badge, n);
    updateSideViolationBadge();
  }

  /* 未读数增长即提示：realtime 在老 WebView 上易丢事件，这里由「未读计数变大」统一驱动 toast，
     realtime 事件只负责立刻触发一次计数刷新，避免两条重复提示。
     首次拉取只建立基线（prev 为 null），不提示。 */
  function noticeUnreadGrow(key, n, label) {
    if (!state.seenUnread) state.seenUnread = {};
    var prev = state.seenUnread[key];
    state.seenUnread[key] = n;
    if (prev === null || prev === undefined) return;
    if (n > prev) toast('收到 ' + (n - prev) + ' 条新的' + label);
  }

  /* 后端 SQL 未执行时，RPC 会报 PGRST202「找不到函数」。
     以前这里静默吞掉，导致「明明没生效却毫无线索」。改为整场会话只提示一次。 */
  function warnUnreadRpcMissing(e) {
    var m = (e && (e.message || e.code || '')) || '';
    if (!/PGRST202|Could not find the function|does not exist|schema cache/i.test(String(m))) return;
    if (state.unreadRpcWarned) return;
    state.unreadRpcWarned = true;
    toast('管理通知功能未启用：请在 Supabase 执行 20260804_admin_unread_all.sql');
  }

  // 拉取某板块未读数
  function loadUnread(key) {
    var k = unreadKind(key);
    if (!k || !state.isAdmin) return Promise.resolve(0);
    return Promise.resolve(sb.rpc(k.count))
      .then(function (r) {
        if (r.error) throw r.error;
        var n = (r.data === null || r.data === undefined) ? 0 : Number(r.data);
        noticeUnreadGrow(key, n, k.label);
        paintUnread(key, n);
        return n;
      })
      .catch(function (e) {
        warnUnreadRpcMissing(e);
        paintUnread(key, 0);
        return 0;
      });
  }

  function loadAllUnread() {
    if (!state.isAdmin) return;
    for (var i = 0; i < UNREAD_KINDS.length; i++) loadUnread(UNREAD_KINDS[i].key);
  }

  // 某板块全部标为已读
  function markUnreadRead(key) {
    var k = unreadKind(key);
    if (!k || !state.isAdmin) return Promise.resolve();
    if (!state.seenUnread) state.seenUnread = {};
    state.seenUnread[key] = 0;
    paintUnread(key, 0);
    return Promise.resolve(sb.rpc(k.mark))
      .then(function (r) { if (r.error) throw r.error; paintUnread(key, 0); })
      .catch(function () { paintUnread(key, 0); });
  }

  // 按 tab key 重新拉取列表内容（用于「停留在该 tab 时自动出现新记录」）
  function refreshTabList(key) {
    if (key === 'wordlog')     return refreshWordLogList();
    if (key === 'userreports') return refreshUserReportList();
    if (key === 'reports')     return refreshAdminReportList();
    if (key === 'appeals')     return refreshAdminAppealList();
    return Promise.resolve();
  }

  /* 轮询兜底：老 WebView 的 WebSocket 容易静默断开，单靠 realtime 不可靠。
     8 秒一轮，四个板块全部刷新计数；正在查看的 tab 顺带刷新列表并标已读。 */
  function startWordLogUnreadPoller() {
    if (state.wordLogUnreadTimer) return;
    // 仅每 8 秒刷新未读徽章计数；列表内容一律由用户点「刷新」按钮（或切 tab）触发，不做自动刷新
    state.wordLogUnreadTimer = setInterval(function () {
      if (!state.isAdmin) return;
      for (var i = 0; i < UNREAD_KINDS.length; i++) {
        (function (key) {
          loadUnread(key);
        })(UNREAD_KINDS[i].key);
      }
    }, 8000);
  }

  function stopWordLogUnreadPoller() {
    if (state.wordLogUnreadTimer) {
      clearInterval(state.wordLogUnreadTimer);
      state.wordLogUnreadTimer = null;
    }
  }

  function clearAllUnreadBadges() {
    for (var i = 0; i < UNREAD_KINDS.length; i++) paintUnread(UNREAD_KINDS[i].key, 0);
  }

  /* 管理后台四大板块的实时 INSERT 统一处理。
     只负责「立刻刷新一次未读计数」，toast 由 loadUnread 的未读增量逻辑统一发出，
     避免 realtime 与轮询各弹一次造成重复提示。 */
  function onAdminFeedInsert(payload) {
    if (!state.isAdmin) return;
    if (!payload || !payload.new) return;
    var k = unreadKindByTable(payload.table);
    if (!k) return;
    loadUnread(k.key);   // 仅更新未读徽章；列表不自动刷新，需用户点「刷新」按钮
  }

  /* 违禁词记录被清空（DELETE）后，GM 后台与管理员面板若正打开该 tab，自动刷新列表。
     清空会一次性删除多条，用 400ms 节流避免高频重拉；GM 后台同时清空搜索框，
     让用户直接看到「暂无违禁词检测记录」而非「无匹配结果」。 */
  function onWordLogDelete() {
    if (!state.isAdmin) return;
    if (state.gmPanelOpen && state.gmCurrentTab === 'wordlog') {
      var s = $('gm-word-log-search'); if (s) s.value = '';
      if (state.wordLogDeleteTimer) clearTimeout(state.wordLogDeleteTimer);
      state.wordLogDeleteTimer = setTimeout(function () {
        state.wordLogDeleteTimer = null;
        openGmWordLogTab();
      }, 400);
    }
    if (state.adminPanelOpen && adminTabCurrent === 'wordlog') {
      if (state.wordLogDeleteTimer) clearTimeout(state.wordLogDeleteTimer);
      state.wordLogDeleteTimer = setTimeout(function () {
        state.wordLogDeleteTimer = null;
        refreshWordLogList();
      }, 400);
    }
  }

  // 兼容旧调用点
  function loadWordLogUnread()    { return loadUnread('wordlog'); }
  function markWordLogReadAll()   { return markUnreadRead('wordlog'); }
  function loadUserReportUnread() { return loadUnread('userreports'); }
  function markUserReportReadAll(){ return markUnreadRead('userreports'); }

  // 管理员称号「首次登录」公告：
  // 用 localStorage 记录迁移状态，仅在「从非管理员变为管理员」的那次登录显示一次；
  // 若称号被撤销后重新获得，会再次提示。纯开发者（无管理员称号）不触发。
  function syncAdminAnnounceState() {
    if (!state.uid) return;
    var KEY = 'admin_announce_' + state.uid;
    try {
      if (state.hasAdminTitle) {
        var prev = localStorage.getItem(KEY);
        if (prev !== '1') showAdminAnnouncement();
        localStorage.setItem(KEY, '1');
      } else {
        localStorage.setItem(KEY, '0');
      }
    } catch (e) {}
  }

  function showAdminAnnouncement() {
    showModal('admin-announce-modal');
  }

  // 权限被撤销（GM 撤回「管理员」称号）时：隐藏卡片并提示
  function onAdminRevoked() {
    state.isAdmin = false;
    updateAdminCard();
    stopWordLogUnreadPoller();
    clearAllUnreadBadges();
    hideModal('admin-panel');
    toast('您的管理员权限已被撤销');
  }

  var adminTabCurrent = 'reports';

  // 收集某类内容的隐藏状态：global = 全网隐藏；my = 当前用户本人忽略
  function loadHideSets(type) {
    return sb.rpc('list_content_hides', { p_target_type: type })
      .then(function (r) {
        var rows = (r && r.data) || [];
        var global = {}, my = {};
        rows.forEach(function (h) {
          var info = { kind: h.hide_kind, created_at: h.created_at };
          if (h.hide_kind === 'global') global[h.target_id] = info;
          else if (h.hide_kind === 'ignore' && h.admin_uid === state.uid) my[h.target_id] = info;
        });
        return { global: global, my: my };
      })
      .catch(function () { return { global: {}, my: {} }; });
  }

  // 判断某条隐藏记录的撤销窗口是否已过期（10 分钟）
  function isUndoExpired(createdAt) {
    if (!createdAt) return true;
    var t = new Date(createdAt).getTime();
    if (!t || isNaN(t)) return true;
    return (Date.now() - t) > 10 * 60 * 1000;
  }

  function rerenderCurrentAdminTab() {
    if (adminTabCurrent === 'reports') openAdminReports();
    else if (adminTabCurrent === 'wordlog') openAdminWordLog();
    else if (adminTabCurrent === 'userreports') openUserReports();
    else if (adminTabCurrent === 'appeals') openAdminAppeals();
  }

  // 管理员「违禁接收」面板：列表不自动轮询，由用户点击「刷新」按钮手动刷新。

  // 隐藏后的占位行：内容本身不显示，仅留恢复入口；撤销仅在 10 分钟内有效
  function renderHiddenRow(type, id, kind, createdAt) {
    var row = el('div', 'gm-hidden-row');
    row.appendChild(el('span', 'gm-hidden-text',
      kind === 'global' ? '已处理隐藏（全员不可见）' : '已忽略（仅你自己不可见）'));
    if (isUndoExpired(createdAt)) {
      row.appendChild(el('span', 'gm-hidden-expired', '已超 10 分钟，不可撤销'));
    } else {
      var undo = el('button', 'btn-mini', '撤销');
      undo.type = 'button';
      undo.onclick = function () {
        sb.rpc('clear_content_hide', { p_target_type: type, p_target_id: id, p_kind: kind })
          .then(function (r) { if (r.error) throw r.error; rerenderCurrentAdminTab(); })
          .catch(function (e) {
            var m = (e && (e.message || '')) || '';
            if (/UNDO_WINDOW_EXPIRED/.test(m)) toast('已超过 10 分钟撤销窗口');
            else toast('撤销失败：' + friendlyError(e));
          });
      };
      row.appendChild(undo);
    }
    return row;
  }

  // 禁言操作行（天/时/分 + 禁言 + 解除禁言）；禁言后全网隐藏
  // content：被举报的消息内容（仅 type==='user_report' 时传入），禁言后同时登记到违禁词库与违禁词记录
  // reportType：举报类型（message/image/video/nickname/other 等）；仅 message 类型才写入违禁词库
  function buildMuteRow(type, id, offenderUid, content, reportType) {
    var muteRow = el('div', 'gm-mute-row');
    var durLabel = el('span', 'gm-mute-label', '禁言：');
    var inpD = el('input', 'gm-dur-input'); inpD.type = 'number'; inpD.min = '0'; inpD.max = '20'; inpD.value = '1'; inpD.placeholder = '天';
    var inpH = el('input', 'gm-dur-input'); inpH.type = 'number'; inpH.min = '0'; inpH.max = '23'; inpH.value = '0'; inpH.placeholder = '时';
    var inpM = el('input', 'gm-dur-input'); inpM.type = 'number'; inpM.min = '0'; inpM.max = '59'; inpM.value = '0'; inpM.placeholder = '分';
    var muteBtn = el('button', 'btn-mini', '禁言');
    muteBtn.type = 'button';
    muteBtn.onclick = function () {
      var d = parseInt(inpD.value, 10) || 0, h = parseInt(inpH.value, 10) || 0, m = parseInt(inpM.value, 10) || 0;
      var total = d * 1440 + h * 60 + m;
      if (total < 1) { toast('请至少填写 1 分钟'); return; }
      if (total > 28800) { toast('管理员禁言上限为 20 天'); return; }
      sb.rpc('admin_mute_user', { p_user_id: offenderUid, p_days: d, p_hours: h, p_minutes: m })
        .then(function (r) { if (r.error) throw r.error; return sb.rpc('set_content_hide', { p_target_type: type, p_target_id: id, p_kind: 'global' }); })
        .then(function () {
          // 举报禁言联动：仅用户举报-文字消息才写入违禁词库 + 违禁词记录
          if (type === 'user_report' && content && reportType === 'message') {
            // target_ref 格式为「纯内容  (时间 · 发送者)」，去掉尾部 meta，只取纯消息内容
            var word = (content || '').trim().replace(/\s+\([^)]*\)\s*$/, '');
            if (!word) return;
            return Promise.resolve(sb.rpc('admin_add_forbidden_word', { p_word: word, p_note: '来自举报禁言' }))
              .catch(function () { /* 词库已存在则忽略 */ })
              .then(function () {
                return Promise.resolve(sb.rpc('admin_add_word_warning', { p_user_id: offenderUid, p_word: word, p_content: content, p_peer_id: null }));
              })
              .catch(function () { /* 后端 RPC 未部署时不影响禁言主流程 */ })
              .then(function () { loadForbiddenWords(); }); // 立即刷新客户端词库缓存，使新词即时生效
          }
        })
        .then(function () { toast('已对该用户禁言 ' + muteLenText(d, h, m) + '，并隐藏该内容、加入违禁词'); rerenderCurrentAdminTab(); })
        .catch(function (e) { var msg = (e && (e.message || '')) || ''; if (/ADMIN_FORBIDDEN/.test(msg)) onAdminRevoked(); else toast('禁言失败：' + friendlyError(e)); });
    };
    var unmuteBtn = el('button', 'btn-mini gm-danger', '解除禁言');
    unmuteBtn.type = 'button';
    unmuteBtn.onclick = function () {
      sb.rpc('admin_unmute_user', { p_user_id: offenderUid })
        .then(function (r) { if (r.error) throw r.error; toast('已解除禁言'); rerenderCurrentAdminTab(); })
        .catch(function (e) { var m2 = (e && (e.message || '')) || ''; if (/ADMIN_FORBIDDEN/.test(m2)) onAdminRevoked(); else toast('操作失败：' + friendlyError(e)); });
    };
    muteRow.appendChild(durLabel); muteRow.appendChild(inpD); muteRow.appendChild(inpH); muteRow.appendChild(inpM); muteRow.appendChild(muteBtn); muteRow.appendChild(unmuteBtn);
    return muteRow;
  }

  function ignoreBtn(type, id) {
    var b = el('button', 'btn-mini', '忽略');
    b.type = 'button';
    b.onclick = function () {
      sb.rpc('set_content_hide', { p_target_type: type, p_target_id: id, p_kind: 'ignore' })
        .then(function (r) { if (r.error) throw r.error; toast('已忽略，仅你自己不再显示'); rerenderCurrentAdminTab(); })
        .catch(function (e) { toast('操作失败：' + friendlyError(e)); });
    };
    return b;
  }

  function noMuteBtn(type, id) {
    var b = el('button', 'btn-mini gm-danger', '不禁言');
    b.type = 'button';
    b.onclick = function () {
      sb.rpc('set_content_hide', { p_target_type: type, p_target_id: id, p_kind: 'global' })
        .then(function (r) { if (r.error) throw r.error; toast('已标记并不再显示'); rerenderCurrentAdminTab(); })
        .catch(function (e) { toast('操作失败：' + friendlyError(e)); });
    };
    return b;
  }

  function openAdminPanel() {
    // 进入前再校验一次权限（GM 可能已撤回称号）
    sb.rpc('is_admin_user')
      .then(function (r) {
        var ok = r && !r.error && r.data === true;
        if (!ok) { onAdminRevoked(); return; }
        state.isAdmin = true;
        updateAdminCard();
        startWordLogUnreadPoller();
        state.adminPanelOpen = true;
        showModal('admin-panel');
        $('admin-report-list').innerHTML = '<div class="gm-empty">加载中…</div>';
        openAdminReports();
        loadAllUnread();
      })
      .catch(function () { toast('权限校验失败，请重试'); });
  }

  function refreshAdminReportList(silent) {
    var box = $('admin-report-list');
    if (!box) return Promise.resolve();
    if (!silent) box.innerHTML = '<div class="gm-empty">加载中…</div>';
    return Promise.resolve(sb.rpc('admin_list_reports'))
      .then(function (r) {
        if (r.error) throw r.error;
        var rows = r.data || [];
        return loadHideSets('forbidden_report').then(function (sets) {
          box.innerHTML = '';
          if (!rows.length) { box.innerHTML = '<div class="gm-empty">暂无违规上报</div>'; return; }
          rows.forEach(function (rep) {
            var hideInfo = sets.global[rep.id] || sets.my[rep.id] || null;
            var hidden = hideInfo ? hideInfo.kind : null;
            // 方案一：global 隐藏超过 10 分钟后，管理列表不再显示该占位行（记录仍保留，内容仍隐藏）
            // ignore（个人忽略/删除）直接不显示占位，无需撤销
            if (hidden === 'ignore') return;
            if (hidden === 'global' && isUndoExpired(hideInfo.created_at)) return;
            if (hidden === 'global') box.appendChild(renderHiddenRow('forbidden_report', rep.id, hidden, hideInfo.created_at));
            else box.appendChild(renderReportCard(rep, 'admin'));
          });
        });
      })
      .catch(function (e) {
        var m = (e && (e.message || '')) || '';
        if (/ADMIN_FORBIDDEN/.test(m)) { onAdminRevoked(); return; }
        if (silent) return;
        box.innerHTML = '<div class="gm-empty">加载失败：' + friendlyError(e) + '</div>';
      });
  }

  function openAdminReports() {
    adminTabCurrent = 'reports';
    markUnreadRead('reports');
    return refreshAdminReportList();
  }

  // 用户手动举报（昵称/信息/视频/图片）→ 管理员 / 开发者管理页展示
  function refreshUserReportList(silent) {
    var box = $('admin-userreport-list');
    if (!box) return Promise.resolve();
    if (!silent) box.innerHTML = '<div class="gm-empty">加载中…</div>';
    return Promise.resolve(sb.rpc('list_user_reports'))
      .then(function (r) {
        if (r.error) throw r.error;
        var rows = r.data || [];
        return loadHideSets('user_report').then(function (sets) {
          box.innerHTML = '';
          if (!rows.length) { box.innerHTML = '<div class="gm-empty">暂无用户举报</div>'; var saE = $('admin-ur-selectall'); if (saE) saE.checked = false; updateUrCount(); return; }
          rows.forEach(function (rep) {
            var hideInfo = sets.global[rep.id] || sets.my[rep.id] || null;
            var hidden = hideInfo ? hideInfo.kind : null;
            // 方案一：global 隐藏超过 10 分钟后，管理列表不再显示该占位行（记录仍保留，内容仍隐藏）
            // ignore（个人忽略/删除）直接不显示占位，无需撤销
            if (hidden === 'ignore') return;
            if (hidden === 'global' && isUndoExpired(hideInfo.created_at)) return;
            if (hidden === 'global') box.appendChild(renderHiddenRow('user_report', rep.id, hidden, hideInfo.created_at));
            else box.appendChild(renderUserReportCard(rep));
          });
          var saU = $('admin-ur-selectall'); if (saU) saU.checked = false;
          updateUrCount();
        });
      })
      .catch(function (e) {
        var m = (e && (e.message || '')) || '';
        if (/ADMIN_FORBIDDEN/.test(m)) { onAdminRevoked(); return; }
        if (silent) return;
        box.innerHTML = '<div class="gm-empty">加载失败：' + friendlyError(e) + '</div>';
      });
  }

  function openUserReports() {
    adminTabCurrent = 'userreports';
    markUserReportReadAll();
    refreshUserReportList();
  }

  function renderUserReportCard(rep) {
    // 本人被举报：管理员不可审理自己的内容（后端 admin_mute_user 也会兜底拒绝）
    var isSelfReport = (rep.reported_kind === 'user' && rep.reported_id && rep.reported_id === state.uid);
    var card = el('div', 'gm-report');
    // 多选勾选框（批量禁言 / 不禁言 / 删除用）
    var selRow = el('div', 'wl-check-row');
    var cb = el('input');
    cb.type = 'checkbox';
    cb.className = 'ur-check';
    cb.setAttribute('data-id', rep.id || '');
    if (rep.reported_kind === 'user' && rep.reported_id) cb.setAttribute('data-uid', rep.reported_id);
    cb.title = '选择此举报';
    selRow.appendChild(cb);
    if (!isSelfReport) card.appendChild(selRow);
    var head = el('div', 'gm-report-head');
    var name = el('div', 'gm-report-name',
      (rep.reporter_nickname || '(匿名)') + ' 举报 ' + (rep.reported_name || (rep.reported_kind === 'group' ? '群聊' : '用户')));
    var badge = el('div', 'gm-report-badge' + (rep.status === 'handled' ? ' done' : ''),
      rep.status === 'handled' ? '已处理' : '待处理');
    head.appendChild(name); head.appendChild(badge);
    card.appendChild(head);

    var typeTxt = { nickname: '昵称', message: '信息', video: '视频', image: '图片', other: '其他' }[rep.report_type] || rep.report_type;
    card.appendChild(el('div', 'gm-report-sub',
      '类型：' + typeTxt + ' · 提交时间：' + (rep.created_at ? rep.created_at.replace('T', ' ').slice(0, 16) : '—')));

    if (rep.reporter_phone) card.appendChild(el('div', 'gm-report-sub', '举报人手机号：' + rep.reporter_phone));
    if (rep.target_ref)   card.appendChild(el('div', 'gm-report-line', '被举报内容：' + rep.target_ref));
    if (rep.detail)       card.appendChild(el('div', 'gm-report-line', '补充说明：' + rep.detail));

    // 任何带 file_path 的举报（图片/视频/信息类型皆可能携带）都渲染缩略图，点击大图预览（复用 lightbox 全屏框）
    if (rep.file_path) {
      var isVid = rep.report_type === 'video' || /\.(mp4|webm|mov|ogg|m4v)$/i.test(rep.file_path || '');
      var media = el('div', 'gm-report-media');
      var thumb = document.createElement(isVid ? 'video' : 'img');
      if (isVid) { thumb.controls = true; thumb.preload = 'metadata'; thumb.playsInline = true; }
      else { thumb.alt = '举报图片'; thumb.loading = 'lazy'; }
      thumb.className = 'report-thumb';
      media.appendChild(thumb);
      card.appendChild(media);
      signedUrl(rep.file_path).then(function (u) {
        if (!u) return;
        if (isVid) {
          thumb.src = u;
          thumb.onclick = function (e) { e.stopPropagation(); openReportPreview(u, true); };
        } else {
          thumb.src = u;
          thumb.onclick = function () { openReportPreview(u, false); };
        }
      });
    }

    // 本人被举报：管理员不可审理自己的内容，直接结束（不渲染处置按钮）
    if (isSelfReport) {
      card.appendChild(el('div', 'gm-report-note', '本人被举报，无法审理（需由其他管理员 / 开发者处理）'));
      return card;
    }
    // —— 处置：禁言（全网隐藏）/ 不禁言（全网隐藏）/ 忽略（仅自己隐藏）——
    // 说明：原卡片上的「标记处理 / 撤销处理」单按钮已移除（v163），统一由批量栏的「批量不禁言」完成标记处理，
    //       单个举报如需处置走下方禁言 / 不禁言 / 忽略按钮。
    card.appendChild(buildMuteRow('user_report', rep.id, rep.reported_id, rep.target_ref, rep.report_type));
    var acts = el('div', 'gm-report-acts');
    acts.appendChild(noMuteBtn('user_report', rep.id));
    acts.appendChild(ignoreBtn('user_report', rep.id));
    card.appendChild(acts);
    return card;
  }

  // 管理员面板：违禁词记录（任意检测，不限于好友）
  // 只刷新「违禁词记录」列表内容（不含标已读逻辑），供打开 tab 与轮询实时刷新共用
  function refreshWordLogList(silent) {
    var box = $('admin-word-log-list');
    if (!box) return Promise.resolve();
    if (!silent) box.innerHTML = '<div class="gm-loading">加载中…</div>';
    return Promise.resolve(sb.rpc('admin_list_word_log'))
      .then(function (r) {
        if (r.error) throw r.error;
        var rows = r.data || [];
        return loadHideSets('word_warning').then(function (sets) {
          box.innerHTML = '';
          if (!rows.length) { box.innerHTML = '<div class="gm-empty">暂无违禁词检测记录</div>'; return; }
          var CAP = 100;
          var shown = 0;
          rows.forEach(function (w) {
            if (shown >= CAP) return;
            var hideInfo = sets.global[w.id] || sets.my[w.id] || null;
            var hidden = hideInfo ? hideInfo.kind : null;
            // 方案一：global 隐藏超过 10 分钟后，管理列表不再显示该占位行（记录仍保留，内容仍隐藏）
            // ignore（个人忽略/删除）直接不显示占位，无需撤销
            if (hidden === 'ignore') return;
            if (hidden === 'global' && isUndoExpired(hideInfo.created_at)) return;
            if (hidden === 'global') box.appendChild(renderHiddenRow('word_warning', w.id, hidden, hideInfo.created_at));
            else box.appendChild(renderWordLogCard(w, 'admin'));
            shown++;
          });
          if (shown === 0) {
            box.innerHTML = '<div class="gm-empty">暂无违禁词检测记录</div>';
          } else if (rows.length > CAP) {
            box.appendChild(el('div', 'gm-empty', '仅显示最近 ' + CAP + ' 条（共 ' + rows.length + ' 条）'));
          }
          var saA = $('admin-wl-selectall'); if (saA) saA.checked = false;
          updateWlCount('admin');
        });
      })
      .catch(function (e) {
        var m = (e && (e.message || '')) || '';
        if (/ADMIN_FORBIDDEN/.test(m)) { onAdminRevoked(); return; }
        if (silent) return;
        box.innerHTML = '<div class="gm-empty">暂无违禁词检测记录</div>';
      });
  }

  function openAdminWordLog() {
    adminTabCurrent = 'wordlog';
    // 打开 tab 即视为已读，先清零数字提示再拉数据
    markWordLogReadAll();
    return refreshWordLogList();
  }

  // 管理员面板：禁言申诉列表（查看 + 通过/驳回）
  function refreshAdminAppealList(silent) {
    var box = $('admin-appeal-list');
    if (!box) return Promise.resolve();
    if (!silent && !state.adminAppealsAll) box.innerHTML = '<div class="gm-loading">加载中…</div>';
    return Promise.resolve(sb.rpc('admin_list_mute_appeals'))
      .then(function (r) {
        if (r.error) throw r.error;
        state.adminAppealsAll = r.data || [];
        renderAdminAppeals();
      })
      .catch(function (e) {
        var m = (e && (e.message || '')) || '';
        if (/ADMIN_FORBIDDEN/.test(m)) { onAdminRevoked(); return; }
        box.innerHTML = '<div class="gm-empty">加载失败：' + friendlyError(e) + '</div>';
      });
  }

  function openAdminAppeals() {
    adminTabCurrent = 'appeals';
    markUnreadRead('appeals');
    return refreshAdminAppealList();
  }

  function renderAdminAppeals() {
    var box = $('admin-appeal-list');
    if (!box) return;
    var kw = ((($('admin-appeal-search') && $('admin-appeal-search').value) || '').trim().toLowerCase());
    var rows = state.adminAppealsAll || [];
    if (kw) {
      rows = rows.filter(function (a) {
        var n = (a.nickname || '').toLowerCase();
        var p = (a.phone || '').toLowerCase();
        return n.indexOf(kw) >= 0 || p.indexOf(kw) >= 0;
      });
    }
    // 普通管理员视图：已处理（approved/rejected）超过 10 分钟自动清空；GM 后台保留全部
    rows = rows.filter(function (a) {
      if (a.status === 'pending') return true;
      return !isUndoExpired(a.reviewed_at);
    });
    box.innerHTML = '';
    if (!rows.length) { box.innerHTML = '<div class="gm-empty">' + (kw ? '无匹配结果' : '暂无禁言申诉') + '</div>'; return; }
    rows.forEach(function (a) { box.appendChild(buildAppealCard(a, 'admin')); });
  }

  function buildAppealCard(a, mode) {
    var card = el('div', 'gm-report');
    var head = el('div', 'gm-report-head');
    var name = el('div', 'gm-report-name', (a.nickname || '(无昵称)') + ' · ' + (a.phone || '—'));
    head.appendChild(name);
    var badge = el('div', 'gm-report-badge' + (a.status === 'pending' ? '' : ' done'),
      a.status === 'pending' ? '待处理' : (a.status === 'approved' ? '已通过' : '已驳回'));
    head.appendChild(badge);
    card.appendChild(head);
    card.appendChild(el('div', 'gm-report-sub', '提交时间：' + (a.created_at ? a.created_at.replace('T', ' ').slice(0, 16) : '—')));
    card.appendChild(el('div', 'gm-report-line', '申诉理由：' + (a.reason || '')));

    var isSelfAppeal = (mode === 'admin' && a.user_id && a.user_id === state.uid);
    if (a.status === 'pending') {
      if (isSelfAppeal) {
        card.appendChild(el('div', 'gm-report-note', '本人申诉，无法审核（需由其他管理员 / 开发者处理）'));
      } else {
        // 目标为管理员、且当前审核人不是开发者时：仅能驳回，不能解禁
        var devOnlyTarget = (mode === 'admin' && !state.isDev && a.is_admin);
        var acts = el('div', 'gm-row-acts');
        var ok = el('button', 'btn-mini', '通过并解禁'); ok.type = 'button';
        if (devOnlyTarget) {
          ok.disabled = true;
          ok.title = '该用户为管理员，仅开发者可解除其禁言';
        }
        ok.onclick = function () {
          if (mode === 'gm') gmReviewAppeal(a.id, 'approve', a.nickname);
          else adminReviewAppeal(a.id, 'approve', a.nickname);
        };
        var no = el('button', 'btn-mini gm-danger', '驳回'); no.type = 'button';
        no.onclick = function () {
          if (mode === 'gm') gmReviewAppeal(a.id, 'reject', a.nickname);
          else adminReviewAppeal(a.id, 'reject', a.nickname);
        };
        acts.appendChild(ok); acts.appendChild(no);
        card.appendChild(acts);
        if (devOnlyTarget) {
          card.appendChild(el('div', 'gm-report-note', '该用户为管理员，仅开发者可解除其禁言（你可驳回，但不能解禁）'));
        }
      }
    } else if (mode === 'admin' && !isUndoExpired(a.reviewed_at)) {
      // 普通管理员：处理完成后 10 分钟内可撤销审核决定（GM 后台始终可见全部，不提供撤销）
      var undoActs = el('div', 'gm-row-acts');
      var undo = el('button', 'btn-mini', '撤销'); undo.type = 'button';
      undo.onclick = function () { adminUndoAppealReview(a.id, a.nickname); };
      undoActs.appendChild(undo);
      card.appendChild(undoActs);
    }
    return card;
  }

  function adminReviewAppeal(id, action, name) {
    var verb = action === 'approve' ? '通过并解禁' : '驳回';
    if (!window.confirm('确认' + verb + '「' + (name || id) + '」的申诉？')) return;
    sb.rpc('admin_review_mute_appeal', { p_id: id, p_action: action })
      .then(function (r) {
        if (r.error) throw r.error;
        toast('已' + (action === 'approve' ? '通过，已解除禁言' : '驳回'));
        openAdminAppeals();
      })
      .catch(function (e) {
        var m = (e && (e.message || '')) || '';
        if (/ADMIN_FORBIDDEN/.test(m)) { onAdminRevoked(); } else { toast('操作失败：' + friendlyError(e)); }
      });
  }

  function adminUndoAppealReview(id, name) {
    if (!window.confirm('确认撤销对「' + (name || id) + '」申诉的审核决定？撤销后该申诉恢复为待处理状态。')) return;
    sb.rpc('admin_undo_mute_appeal_review', { p_id: id })
      .then(function (r) {
        if (r.error) throw r.error;
        toast('已撤销，申诉恢复为待处理');
        openAdminAppeals();
      })
      .catch(function (e) {
        var m = (e && (e.message || '')) || '';
        if (/ADMIN_FORBIDDEN/.test(m)) { onAdminRevoked(); }
        else if (/UNDO_WINDOW_EXPIRED/.test(m)) { toast('已超过 10 分钟撤销窗口'); }
        else { toast('撤销失败：' + friendlyError(e)); }
      });
  }

  function openTitleTab() {
    var box = $('gm-title-list');
    box.innerHTML = '<div class="gm-empty">加载中…</div>';
    sb.rpc('gm_list_titles', { p_pwd: gmPwd })
      .then(function (r) {
        if (r.error) throw r.error;
        renderGmTitles(r.data || []);
      })
      .catch(function (e) {
        var m = (e && (e.message || '')) || '';
        box.innerHTML = /GM_AUTH_FAIL/.test(m)
          ? '<div class="gm-empty">口令已失效，请重新进入</div>'
          : '<div class="gm-empty">加载失败：' + friendlyError(e) + '</div>';
      });
  }

  // 拉取违禁词词库（登录后调用一次，缓存到 state.forbiddenWords）
  function loadForbiddenWords() {
    return sb.from('forbidden_words').select('word')
      .then(function (r) {
        if (r.error) return;
        state.forbiddenWords = (r.data || [])
          .map(function (w) { return (w.word || '').toLowerCase(); })
          .filter(function (w) { return !!w; });
      })
      .catch(function () {});
  }

  // 检测文本是否命中违禁词，命中返回该词（小写），否则 null
  function matchForbidden(text) {
    var low = (text || '').toLowerCase();
    var list = state.forbiddenWords || [];
    for (var i = 0; i < list.length; i++) {
      if (list[i] && low.indexOf(list[i]) >= 0) return list[i];
    }
    return null;
  }

  function condText(t) {
    if (t.cond_type === 'streak') return '连续登录 ' + (t.cond_value || '?') + ' 天自动获得';
    if (t.cond_type === 'total_login') return '累计登录 ' + (t.cond_value || '?') + ' 天自动获得';
    if (t.cond_type === 'clean_streak') return '自注册起满 ' + (t.cond_value || '?') + ' 天且从未触发违禁词警告自动获得；一旦触发即中断，已获得的也会被撤销';
    return '仅 GM 手动授予';
  }

  function renderGmTitles(rows) {
    var box = $('gm-title-list');
    box.innerHTML = '';
    if (!rows.length) { box.appendChild(el('div', 'gm-empty', '暂无称号，点击右上角「+ 新建称号」')); return; }
    rows.forEach(function (t) {
      var card = el('div', 'gm-title-card');
      var head = el('div', 'gm-title-head');
      var nameEl = el('span', 'gm-title-name', t.name);
      nameEl.style.borderColor = t.frame_color;
      nameEl.style.color = t.frame_color;
      head.appendChild(nameEl);
      head.appendChild(el('span', 'gm-title-cond', condText(t)));
      card.appendChild(head);
      if (t.description) card.appendChild(el('div', 'gm-title-desc', t.description));
      card.appendChild(el('div', 'gm-title-usage', '已有 ' + (t.usage_count || 0) + ' 人获得'));

      var actions = el('div', 'gm-title-actions');
      var editBtn = el('button', 'btn-mini', '编辑');
      editBtn.type = 'button';
      editBtn.onclick = function () { openTitleForm(t); };
      var grantBtn = el('button', 'btn-mini gm-confirm', '授予');
      grantBtn.type = 'button';
      grantBtn.onclick = function () { toggleTitleBox(card, t, 'grant'); };
      var revokeBtn = el('button', 'btn-mini gm-danger', '撤销');
      revokeBtn.type = 'button';
      revokeBtn.onclick = function () { toggleTitleBox(card, t, 'revoke'); };
      var delBtn = el('button', 'btn-mini gm-danger', '删除');
      delBtn.type = 'button';
      delBtn.onclick = function () { gmDeleteTitle(t.id, t.name); };
      actions.appendChild(editBtn); actions.appendChild(grantBtn); actions.appendChild(revokeBtn); actions.appendChild(delBtn);
      card.appendChild(actions);

      // 授予/撤销 子面板（可输入手机号或昵称；昵称支持模糊搜索）
      var gbox = el('div', 'gm-grant-box');
      gbox.hidden = true;
      gbox.dataset.mode = 'grant';

      // 模式切换：授予 / 撤销
      var modeRow = el('div', 'gm-mode-row');
      var mGrant = el('button', 'btn-mini', '授予模式');
      mGrant.type = 'button';
      var mRevoke = el('button', 'btn-mini', '撤销模式');
      mRevoke.type = 'button';
      mGrant.onclick = function () { setBoxMode(gbox, 'grant'); };
      mRevoke.onclick = function () { setBoxMode(gbox, 'revoke'); };
      modeRow.appendChild(mGrant); modeRow.appendChild(mRevoke);
      gbox.appendChild(modeRow);

      var inp = el('input');
      inp.type = 'text'; inp.placeholder = '输入手机号或昵称（昵称可模糊搜索）'; inp.autocomplete = 'off';
      inp.setAttribute('inputmode', 'text');
      gbox.appendChild(inp);
      var look = el('button', 'btn-mini', '查询');
      look.type = 'button';
      look.onclick = function () { gmTitleLookup(t, inp.value.trim(), gres, card); };
      var cancel = el('button', 'btn-mini', '取消');
      cancel.type = 'button';
      cancel.onclick = function () { gbox.hidden = true; };
      gbox.appendChild(look); gbox.appendChild(cancel);
      var gres = el('div', 'gm-grant-result');
      gbox.appendChild(gres);
      card.appendChild(gbox);
      setBoxMode(gbox, 'grant');

      box.appendChild(card);
    });
  }

  function setBoxMode(gbox, mode) {
    gbox.dataset.mode = mode;
    var btns = gbox.querySelectorAll('.gm-mode-row button');
    for (var i = 0; i < btns.length; i++) {
      var b = btns[i];
      var isGrant = b.textContent.indexOf('授予') >= 0;
      var active = (mode === 'grant' && isGrant) || (mode === 'revoke' && !isGrant);
      if (active) b.classList.add('gm-mode-active'); else b.classList.remove('gm-mode-active');
    }
  }

  function toggleTitleBox(card, t, mode) {
    var gbox = card.querySelector('.gm-grant-box');
    if (!gbox) return;
    gbox.hidden = !gbox.hidden;
    if (!gbox.hidden) setBoxMode(gbox, mode);
  }

  // 授予/撤销 统一搜索：mode = 'grant' 仅显示未获得该称号用户；'revoke' 仅显示已获得该称号用户
  function gmTitleLookup(t, query, resBox, card) {
    var gbox = resBox.parentNode;
    var mode = gbox.dataset.mode || 'grant';
    resBox.innerHTML = '查询中…';
    if (!query) { resBox.innerHTML = '请输入手机号或昵称'; return; }

    function isRpcMissing(e) {
      var m = (e && (e.message || e.code || '')) || '';
      return /PGRST202|Could not find the function|does not exist|schema cache/i.test(String(m));
    }

    function renderRows(rows, holderSet) {
      rows = rows || [];
      if (mode === 'grant' && holderSet) {
        rows = rows.filter(function (u) { return !holderSet[u.id]; });
      }
      if (!rows.length) {
        resBox.innerHTML = (mode === 'grant')
          ? '未找到可授予的用户（可能全部已拥有该称号）'
          : '未找到已获得该称号的用户（可能搜索词不匹配）';
        return;
      }
      resBox.innerHTML = '';
      resBox.appendChild(el('div', 'gm-grant-count',
        (mode === 'grant' ? '找到 ' + rows.length + ' 个可授予用户'
                           : '找到 ' + rows.length + ' 个已获得该称号的用户')));
      rows.forEach(function (u) {
        var row = el('div', 'gm-grant-user-row');
        row.setAttribute('data-uid', u.id);
        var infoTxt = (u.nickname || '(无昵称)') + ' · ' + (u.phone || '') + (u.user_number != null ? ' · #' + u.user_number : '') + (u.remark ? ' · ' + u.remark : '');
        if (mode === 'grant' && holderSet && holderSet[u.id]) infoTxt += '（已拥有）';
        var info = el('div', 'gm-grant-user', infoTxt);
        row.appendChild(info);
        if (mode === 'grant') {
          var ok = el('button', 'btn-mini gm-confirm', '授予');
          ok.type = 'button';
          if (holderSet && holderSet[u.id]) {
            ok.disabled = true;
            ok.textContent = '已授予';
            ok.classList.remove('gm-confirm');
          }
          ok.onclick = function () { gmGrantTitle(u.id, t, row, card); };
          row.appendChild(ok);
        } else {
          var rv = el('button', 'btn-mini gm-danger', '撤销');
          rv.type = 'button';
          rv.onclick = function () { gmRevokeTitleFromTab(u.id, t, row, card); };
          row.appendChild(rv);
        }
        resBox.appendChild(row);
      });
    }

    function fetchHolders(done) {
      if (mode !== 'grant') { done({}); return; }
      sb.rpc('gm_get_title_holders', { p_pwd: gmPwd, p_title_id: t.id })
        .then(function (r) {
          if (r.error && isRpcMissing(r.error)) { done(null); return; }
          var set = {};
          (r.data || []).forEach(function (h) { if (h.user_id) set[h.user_id] = 1; });
          done(set);
        })
        .catch(function (e) {
          if (isRpcMissing(e)) { done(null); }
          else { done({}); }
        });
    }

    fetchHolders(function (holderSet) {
      var rpc = (mode === 'grant') ? 'gm_search_users_for_title' : 'gm_search_users_with_title';
      sb.rpc(rpc, { p_pwd: gmPwd, p_query: query, p_title_id: t.id })
        .then(function (r) {
          if (r.error && isRpcMissing(r.error)) {
            if (mode === 'grant') {
              if (holderSet === null) {
                resBox.innerHTML = '授予搜索需先执行最新 SQL 迁移（gm_search_users_for_title / gm_get_title_holders），否则无法排除已授予用户';
                return;
              }
              return sb.rpc('gm_search_users', { p_pwd: gmPwd, p_query: query })
                .then(function (r2) { renderRows(r2.data, holderSet); });
            }
            resBox.innerHTML = '撤销搜索功能需要先执行最新 SQL 迁移（gm_search_users_with_title）';
            return;
          }
          renderRows(r.data, holderSet);
        })
        .catch(function (e) {
          if (isRpcMissing(e)) {
            if (mode === 'grant') {
              if (holderSet === null) {
                resBox.innerHTML = '授予搜索需先执行最新 SQL 迁移（gm_search_users_for_title / gm_get_title_holders），否则无法排除已授予用户';
                return;
              }
              sb.rpc('gm_search_users', { p_pwd: gmPwd, p_query: query })
                .then(function (r2) { renderRows(r2.data, holderSet); })
                .catch(function (e2) { resBox.innerHTML = '查询失败：' + friendlyError(e2); });
            } else {
              resBox.innerHTML = '撤销搜索功能需要先执行最新 SQL 迁移（gm_search_users_with_title）';
            }
            return;
          }
          resBox.innerHTML = '查询失败：' + friendlyError(e);
        });
    });
  }

  function gmGrantTitle(uid, t, row, card) {
    sb.rpc('gm_grant_title', { p_pwd: gmPwd, p_user_id: uid, p_title_id: t.id })
      .then(function (r) {
        if (r.error) throw r.error;
        toast('已授予「' + t.name + '」');
        // 同步前端头像框；refreshAdminStatus 兜底刷新自身强制称号
        loadDisplayTitles().then(refreshAdminStatus).then(applySelfTitle).then(renderConversations);
        // 从搜索结果中移除该用户，避免重复授予
        if (row && row.parentNode) domRemove(row);
        // 更新卡片上的“已有 N 人获得”
        if (card) {
          var usageEl = card.querySelector('.gm-title-usage');
          if (usageEl) {
            t.usage_count = (t.usage_count || 0) + 1;
            usageEl.textContent = '已有 ' + t.usage_count + ' 人获得';
          }
        }
        // 停留在当前授予页面，不关闭子面板
      })
      .catch(function (e) { toast('授予失败：' + friendlyError(e)); });
  }

  // 称号管理界面内的撤销：成功后移除该行并递减计数，停留在当前页面
  function gmRevokeTitleFromTab(uid, t, row, card) {
    if (!window.confirm('确认撤销「' + t.name + '」称号？')) return;
    sb.rpc('gm_revoke_title', { p_pwd: gmPwd, p_user_id: uid, p_title_id: t.id })
      .then(function (r) {
        if (r.error) throw r.error;
        toast('已撤销「' + t.name + '」');
        loadDisplayTitles().then(refreshAdminStatus).then(applySelfTitle).then(renderConversations);
        // 从搜索结果中移除该用户，方便继续撤销下一位
        if (row && row.parentNode) domRemove(row);
        // 更新卡片上的“已有 N 人获得”
        if (card) {
          var usageEl = card.querySelector('.gm-title-usage');
          if (usageEl) {
            t.usage_count = Math.max(0, (t.usage_count || 1) - 1);
            usageEl.textContent = '已有 ' + t.usage_count + ' 人获得';
          }
        }
        // 停留在当前撤销页面，不关闭子面板
      })
      .catch(function (e) { toast('撤销失败：' + friendlyError(e)); });
  }

  function gmDeleteTitle(id, name) {
    if (!window.confirm('确认删除称号「' + name + '」？已获得该称号的用户也会一并失去。')) return;
    sb.rpc('gm_delete_title', { p_pwd: gmPwd, p_title_id: id })
      .then(function (r) {
        if (r.error) throw r.error;
        toast('已删除称号：' + name);
        openTitleTab();
      })
      .catch(function (e) { toast('删除失败：' + friendlyError(e)); });
  }

  // 新建 / 编辑称号表单
  function autoCondTypes() { return ['streak', 'total_login', 'clean_streak']; }
  function setDaysLabel(cond) {
    var lbl = $('gm-title-days-label');
    if (lbl) lbl.textContent = (cond === 'total_login') ? '累计天数' : '连续天数';
  }

  function openTitleForm(editTitle) {
    if (editTitle) {
      state.editingTitleId = editTitle.id;
      $('gm-title-name').value = editTitle.name || '';
      $('gm-title-desc').value = editTitle.description || '';
      $('gm-title-color').value = editTitle.frame_color || '#ffd700';
      $('gm-title-style').value = editTitle.frame_style || 'ring';
      $('gm-title-cond').value = editTitle.cond_type || 'manual';
      $('gm-title-days').value = editTitle.cond_value || 7;
      var isAuto = autoCondTypes().indexOf(editTitle.cond_type) >= 0;
      $('gm-title-days-wrap').hidden = !isAuto;
      setDaysLabel(editTitle.cond_type);
      $('gm-title-modal-title').textContent = '编辑称号';
      $('gm-title-create').textContent = '保存';
    } else {
      state.editingTitleId = null;
      $('gm-title-name').value = '';
      $('gm-title-desc').value = '';
      $('gm-title-color').value = '#ffd700';
      $('gm-title-style').value = 'ring';
      $('gm-title-cond').value = 'manual';
      $('gm-title-days-wrap').hidden = true;
      $('gm-title-days').value = '7';
      setDaysLabel('manual');
      $('gm-title-modal-title').textContent = '新建称号';
      $('gm-title-create').textContent = '创建';
    }
    $('gm-title-error').hidden = true;
    showModal('gm-title-modal');
  }

  function readTitleForm() {
    return {
      name: $('gm-title-name').value.trim(),
      desc: $('gm-title-desc').value.trim(),
      color: $('gm-title-color').value,
      style: $('gm-title-style').value,
      cond: $('gm-title-cond').value,
      days: parseInt($('gm-title-days').value, 10)
    };
  }

  function validateTitleForm(f) {
    if (!f.name) return '请填写称号名称';
    if (autoCondTypes().indexOf(f.cond) >= 0 && (!f.days || f.days < 1)) return '请填写有效的天数';
    return null;
  }

  function gmCreateTitle() {
    var f = readTitleForm();
    var err = $('gm-title-error');
    err.hidden = true;
    var msg = validateTitleForm(f);
    if (msg) { err.textContent = msg; err.hidden = false; return; }
    var btn = $('gm-title-create');
    btn.disabled = true; btn.textContent = '创建中…';
    sb.rpc('gm_create_title', {
      p_pwd: gmPwd, p_name: f.name, p_desc: f.desc, p_color: f.color,
      p_style: f.style, p_cond_type: f.cond, p_value: autoCondTypes().indexOf(f.cond) >= 0 ? f.days : null
    })
      .then(function (r) {
        if (r.error) throw r.error;
        hideModal('gm-title-modal');
        toast('已创建称号：' + f.name);
        openTitleTab();
      })
      .catch(function (e) { err.textContent = '创建失败：' + friendlyError(e); err.hidden = false; })
      .then(function () { btn.disabled = false; btn.textContent = '创建'; });
  }

  function gmUpdateTitle() {
    var id = state.editingTitleId;
    if (!id) return;
    var f = readTitleForm();
    var err = $('gm-title-error');
    err.hidden = true;
    var msg = validateTitleForm(f);
    if (msg) { err.textContent = msg; err.hidden = false; return; }
    var btn = $('gm-title-create');
    btn.disabled = true; btn.textContent = '保存中…';
    sb.rpc('gm_update_title', {
      p_pwd: gmPwd, p_title_id: id, p_name: f.name, p_desc: f.desc, p_color: f.color,
      p_style: f.style, p_cond_type: f.cond, p_value: autoCondTypes().indexOf(f.cond) >= 0 ? f.days : null
    })
      .then(function (r) {
        if (r.error) throw r.error;
        hideModal('gm-title-modal');
        toast('已保存称号：' + f.name);
        openTitleTab();
        loadDisplayTitles().then(applySelfTitle).then(renderConversations);
      })
      .catch(function (e) { err.textContent = '保存失败：' + friendlyError(e); err.hidden = false; })
      .then(function () { btn.disabled = false; btn.textContent = '保存'; });
  }

  function onTitleSubmit() {
    if (state.editingTitleId) gmUpdateTitle();
    else gmCreateTitle();
  }

  // 在用户详情里追加「称号」区块（查看/撤回）
  function renderGmUserTitles(uid) {
    var box = $('gm-detail');
    // 先清理已有的「称号」区块，保证幂等——无论被调用几次都只保留一个
    var olds = box.querySelectorAll('.gm-titles-sub');
    for (var i = 0; i < olds.length; i++) {
      var prev = olds[i].previousElementSibling;
      if (prev && prev.classList && prev.classList.contains('gm-subtitle') && prev.textContent === '称号') prev.parentNode.removeChild(prev);
      olds[i].parentNode.removeChild(olds[i]);
    }
    // 始终插在「禁言管理」之前（若无则追加到末尾）
    var muteSec = box.querySelector('.gm-mute-sec');
    var sub = el('div', 'gm-subtitle', '称号');
    var wrap = el('div', 'gm-titles-sub');
    box.insertBefore(sub, muteSec);
    box.insertBefore(wrap, muteSec);

    wrap.appendChild(el('div', 'gm-loading', '加载中…'));
    sb.rpc('gm_list_user_titles', { p_pwd: gmPwd, p_user_id: uid })
      .then(function (r) {
        if (r.error) throw r.error;
        var rows = r.data || [];
        wrap.innerHTML = '';
        if (!rows.length) { wrap.appendChild(el('div', 'gm-empty', '该用户暂无称号')); return; }
        rows.forEach(function (t) {
          var row = el('div', 'gm-row');
          var txt = el('div', 'gm-row-text');
          txt.appendChild(el('div', 'gm-row-name', t.name));
          txt.appendChild(el('div', 'gm-row-sub', (t.source === 'auto' ? '自动获得' : 'GM 授予')));
          row.appendChild(txt);
          var b = el('button', 'btn-mini gm-danger', '撤回');
          b.type = 'button';
          b.onclick = function () { gmRevokeTitle(uid, t.title_id, t.name); };
          row.appendChild(b);
          wrap.appendChild(row);
        });
      })
      .catch(function (e) {
        wrap.innerHTML = '<div class="gm-empty">加载失败：' + friendlyError(e) + '</div>';
      });
  }

  function gmRevokeTitle(uid, titleId, name) {
    if (!window.confirm('确认撤回称号「' + name + '」？')) return;
    sb.rpc('gm_revoke_title', { p_pwd: gmPwd, p_user_id: uid, p_title_id: titleId })
      .then(function (r) {
        if (r.error) throw r.error;
        toast('已撤回称号：' + name);
        loadDisplayTitles().then(refreshAdminStatus).then(applySelfTitle).then(renderConversations);
        renderGmUserTitles(uid);
      })
      .catch(function (e) { toast('撤回失败：' + friendlyError(e)); });
  }

  function changePassword() {
    var np = $('settings-newpwd').value;
    var cp = $('settings-confirm-pwd').value;
    var err = $('change-pwd-error');
    err.hidden = true;
    if (np.length < 6) { err.textContent = '新密码至少 6 位'; err.hidden = false; return; }
    if (np !== cp) { err.textContent = '两次输入的密码不一致'; err.hidden = false; return; }

    var btn = $('change-pwd-btn');
    btn.disabled = true; btn.textContent = '更新中…';
    sb.auth.updateUser({ password: np })
      .then(function (r) {
        if (r.error) throw r.error;
        resetPwdFields();
        if (state.forceChangePwd) {
          state.forceChangePwd = false;
          $('force-pwd-banner').hidden = true;
          hideModal('settings-modal');
          toast('密码已修改，账号已恢复');
        } else {
          toast('密码已更新，下次登录生效');
        }
      })
      .catch(function (e) {
        var m = (e && e.message) || '';
        if (/re-authenticat|recent login|sign in recently/i.test(m)) {
          err.textContent = '出于安全需要，请先退出登录并重新登录后再修改密码';
        } else {
          err.textContent = friendlyError(e);
        }
        err.hidden = false;
      })
      .then(function () { btn.disabled = false; btn.textContent = '更新密码'; });
  }

  $('settings-btn').addEventListener('click', openSettings);
  $('settings-close').addEventListener('click', closeSettings);
  $('switch-account-settings').addEventListener('click', switchAccountFromSettings);
  $('settings-cancel').addEventListener('click', closeSettings);

  // 好友码区块事件
  var fcPerm = $('fc-mode-perm'); if (fcPerm) fcPerm.addEventListener('change', onFcModeChange);
  var fcTemp = $('fc-mode-temp'); if (fcTemp) fcTemp.addEventListener('change', onFcModeChange);
  var fcCopy = $('fc-copy'); if (fcCopy) fcCopy.addEventListener('click', copyFcCode);
  var fcRegen = $('fc-regen'); if (fcRegen) fcRegen.addEventListener('click', regenFcCode);

  // 禁言提示弹窗（发送被拦截时弹出）
  $('mute-notice-close').addEventListener('click', function () { hideModal('mute-notice-modal'); });
  $('mute-notice-ok').addEventListener('click', function () { hideModal('mute-notice-modal'); });
  // 管理员称号公告弹窗
  $('admin-announce-close').addEventListener('click', function () { hideModal('admin-announce-modal'); });
  $('admin-announce-ok').addEventListener('click', function () { hideModal('admin-announce-modal'); });

  // 举报弹窗
  $('report-close').addEventListener('click', function () { hideModal('report-modal'); });
  $('report-cancel').addEventListener('click', function () { hideModal('report-modal'); });
  $('report-submit').addEventListener('click', submitReport);
  var reportChips = document.querySelectorAll('#report-types .report-chip');
  for (var ri = 0; ri < reportChips.length; ri++) {
    reportChips[ri].addEventListener('click', function () {
      var t = this.getAttribute('data-type');
      state.reportType = t;
      var sibs = document.querySelectorAll('#report-types .report-chip');
      for (var s = 0; s < sibs.length; s++) sibs[s].classList.remove('active');
      this.classList.add('active');
      renderReportTargets();
    });
  }
  var rMemberSearch = $('report-member-search');
  if (rMemberSearch) {
    rMemberSearch.addEventListener('input', renderReportMemberSearch);
    rMemberSearch.addEventListener('keyup', renderReportMemberSearch);
  }
  var rMemberClear = $('report-member-clear');
  if (rMemberClear) rMemberClear.addEventListener('click', clearReportMember);

  $('mute-notice-appeal').addEventListener('click', function () {
    hideModal('mute-notice-modal');
    $('appeal-reason').value = '';
    $('appeal-error').hidden = true;
    showModal('appeal-modal');
  });

  // 禁言申诉弹窗
  $('appeal-close').addEventListener('click', function () { hideModal('appeal-modal'); });
  $('appeal-cancel').addEventListener('click', function () { hideModal('appeal-modal'); });
  $('appeal-open-btn').addEventListener('click', function () {
    var u = state.mutedUntil;
    if (!(u && new Date(u).getTime() > Date.now())) {
      toast('你未被禁言');
      return;
    }
    $('appeal-reason').value = '';
    $('appeal-error').hidden = true;
    showModal('appeal-modal');
  });
  $('appeal-submit').addEventListener('click', function () {
    var reason = $('appeal-reason').value.trim();
    if (reason.length < 5) {
      $('appeal-error').textContent = '申诉理由至少 5 个字';
      $('appeal-error').hidden = false;
      return;
    }
    sb.rpc('submit_mute_appeal', { p_reason: reason })
      .then(function (r) {
        if (r.error) throw r.error;
        toast('申诉已提交，管理员将尽快审核');
        hideModal('appeal-modal');
        refreshAppealSection();
      })
      .catch(function (e) {
        var m = (e && (e.message || '')) || '';
        if (/NOT_MUTED/.test(m)) $('appeal-error').textContent = '你当前未被禁言，无需申诉';
        else if (/REASON_TOO_SHORT/.test(m)) $('appeal-error').textContent = '申诉理由至少 5 个字';
        else $('appeal-error').textContent = '提交失败：' + friendlyError(e);
        $('appeal-error').hidden = false;
      });
  });

  // 问题反馈弹窗
  $('feedback-close').addEventListener('click', function () { hideModal('feedback-modal'); });
  $('feedback-cancel').addEventListener('click', function () { hideModal('feedback-modal'); });
  $('feedback-open-btn').addEventListener('click', function () {
    $('feedback-content').value = '';
    $('feedback-contact').value = '';
    $('feedback-error').hidden = true;
    showModal('feedback-modal');
    loadMyFeedback();
  });
  $('feedback-submit').addEventListener('click', function () {
    var content = $('feedback-content').value.trim();
    var contact = $('feedback-contact').value.trim();
    if (content.length < 5) {
      $('feedback-error').textContent = '反馈内容至少 5 个字';
      $('feedback-error').hidden = false;
      return;
    }
    sb.rpc('submit_feedback', { p_content: content, p_contact: contact })
      .then(function (r) {
        if (r.error) throw r.error;
        toast('反馈已提交，感谢你的建议');
        hideModal('feedback-modal');
        checkFeedbackReplyBadge();
      })
      .catch(function (e) {
        var m = (e && (e.message || '')) || '';
        if (/CONTENT_TOO_SHORT/.test(m)) $('feedback-error').textContent = '反馈内容至少 5 个字';
        else if (/NOT_AUTH/.test(m)) $('feedback-error').textContent = '请先登录后再反馈';
        else $('feedback-error').textContent = '提交失败：' + friendlyError(e);
        $('feedback-error').hidden = false;
      });
  });

  // 我的反馈记录（用户在反馈弹窗内查看 + 开发者/次级开发者多条回复）
  function loadMyFeedback() {
    var box = $('my-feedback-list');
    if (!box) return;
    box.innerHTML = '<div class="gm-loading">加载中…</div>';
    Promise.all([
      sb.rpc('get_my_feedback'),
      // 回复列表可能因后端 SQL 未执行而不存在 → 降级旧版单条回复
      sb.rpc('get_my_feedback_replies').catch(function () { return { data: null }; })
    ])
      .then(function (rs) {
        if (rs[0].error) throw rs[0].error;
        var rows = rs[0].data || [];
        var repRows = (rs[1] && rs[1].data) || null;   // null = 后端未升级
        var repMap = {};
        (repRows || []).forEach(function (r) {
          (repMap[r.feedback_id] = repMap[r.feedback_id] || []).push(r);
        });
        box.innerHTML = '';
        if (!rows.length) { box.innerHTML = '<div class="gm-empty">暂无反馈记录</div>'; return; }
        rows.forEach(function (f) {
          var card = el('div', 'my-fb');
          card.appendChild(el('div', 'my-fb-time', '提交时间：' + (f.created_at ? f.created_at.replace('T', ' ').slice(0, 16) : '—')));
          card.appendChild(el('div', 'my-fb-content', f.content || ''));
          if (f.contact) card.appendChild(el('div', 'my-fb-sub', '联系方式：' + f.contact));
          var replies = repMap ? (repMap[f.id] || []) : [];
          if (repRows === null && f.dev_reply) {
            // 后端未升级：兼容旧的单条回复
            replies = [{ replier_name: '开发者', replier_role: 'dev', content: f.dev_reply, created_at: f.dev_reply_at }];
          }
          replies.forEach(function (r) {
            var rep = el('div', 'my-fb-reply');
            rep.appendChild(el('div', 'my-fb-reply-label', gmFbRoleLabel(r.replier_role) + ' ' + (r.replier_name || '') + ' 回复：'));
            rep.appendChild(el('div', 'my-fb-reply-text', r.content));
            if (r.created_at) rep.appendChild(el('div', 'my-fb-sub', '回复时间：' + r.created_at.replace('T', ' ').slice(0, 16)));
            card.appendChild(rep);
          });
          var hasReply = repRows !== null ? !!f.has_reply : !!f.dev_reply;
          if (hasReply && !f.reply_seen) {
            // 用户打开即视为已读，消除红点（用户本端状态，不影响管理端）
            sb.rpc('mark_feedback_reply_seen', { p_id: f.id }).catch(function () {});
          }
          box.appendChild(card);
        });
        checkFeedbackReplyBadge();
      })
      .catch(function (e) {
        box.innerHTML = '<div class="gm-empty">加载失败：' + friendlyError(e) + '</div>';
      });
  }

  // 检查当前用户是否有未读开发者回复，控制红点
  function checkFeedbackReplyBadge() {
    var badge = $('feedback-badge');
    var navBadge = $('settings-badge');
    sb.rpc('get_my_feedback')
      .then(function (r) {
        var rows = (r.data) || [];
        var unseen = rows.filter(function (f) {
          var has = typeof f.has_reply === 'boolean' ? f.has_reply : !!f.dev_reply;
          return has && !f.reply_seen;
        }).length;
        var show = unseen > 0;
        var label = unseen > 9 ? '9+' : String(unseen);
        if (badge) { badge.hidden = !show; if (show) badge.textContent = label; }
        if (navBadge) { navBadge.hidden = !show; if (show) navBadge.textContent = label; }
      })
      .catch(function () {});
  }

  // 注销账号：入口与各步骤按钮
  $('delete-account-btn').addEventListener('click', openDeleteAccount);
  $('del-account-close').addEventListener('click', function () { hideModal('del-account-modal'); });
  $('del-account-cancel').addEventListener('click', function () { hideModal('del-account-modal'); });
  $('del-account-confirm').addEventListener('click', deleteAccountToVerify);
  $('del-account-verify-close').addEventListener('click', function () { hideModal('del-account-verify'); });
  $('del-account-verify-cancel').addEventListener('click', function () { hideModal('del-account-verify'); });
  $('del-account-verify-btn').addEventListener('click', deleteAccountVerify);
  $('del-account-final-close').addEventListener('click', function () { hideModal('del-account-final'); });
  $('del-account-final-cancel').addEventListener('click', function () { hideModal('del-account-final'); });
  $('del-account-final-btn').addEventListener('click', deleteAccountCommit);
  $('settings-modal').addEventListener('click', function (e) {
    if (e.target === this) closeSettings();
  });

  // 绝对管理员（GM）后台：入口与各步骤
  $('gm-open-btn').addEventListener('click', openGmEntry);
  $('gm-pwd-close').addEventListener('click', function () { hideModal('gm-pwd-modal'); });
  $('gm-pwd-cancel').addEventListener('click', function () { hideModal('gm-pwd-modal'); });
  // v291：口令弹窗由 onGmPwdSubmit 统一分发（GM 后台 / 简易后台共用同一弹窗）
  $('gm-pwd-confirm').addEventListener('click', onGmPwdSubmit);
  $('gm-pwd-input').addEventListener('keydown', function (e) { if (e.key === 'Enter') onGmPwdSubmit(); });
  $('gm-close').addEventListener('click', closeGm);
  $('gm-panel').addEventListener('click', function (e) { if (e.target === this) closeGm(); });
  $('gm-search-btn').addEventListener('click', gmSearch);
  $('gm-search-input').addEventListener('keydown', function (e) { if (e.key === 'Enter') gmSearch(); });

  // 称号管理标签页与表单
  $('gm-tab-users').addEventListener('click', function () { gmSwitchTab('users'); });
  $('gm-tab-reports').addEventListener('click', function () { gmSwitchTab('reports'); });
  $('gm-tab-titles').addEventListener('click', function () { gmSwitchTab('titles'); });
  $('gm-tab-groups').addEventListener('click', function () { gmSwitchTab('groups'); });
  $('gm-tab-appeals').addEventListener('click', function () { gmSwitchTab('appeals'); });
  $('gm-tab-feedback').addEventListener('click', function () { gmSwitchTab('feedback'); });
  $('gm-tab-wordlog').addEventListener('click', function () { gmSwitchTab('wordlog'); });
  $('gm-tab-userreports').addEventListener('click', function () { gmSwitchTab('userreports'); });
  $('gm-tab-bonds').addEventListener('click', function () { gmSwitchTab('bonds'); });
  // 各看板「刷新」按钮（手动刷新）
  $('gm-report-refresh').addEventListener('click', openReportsTab);
  $('gm-userreport-refresh').addEventListener('click', openGmUserReportsTab);
  $('gm-word-log-refresh').addEventListener('click', openGmWordLogTab);
  $('gm-appeal-refresh').addEventListener('click', openGmAppealsTab);
  $('gm-feedback-refresh').addEventListener('click', function () { openGmFeedbackTab(); });
  // 各看板搜索框（输入即过滤，模糊匹配）
  function bindSearch(id, fn) { var e = $(id); if (e) e.addEventListener('input', fn); }
  bindSearch('gm-report-search', renderGmReports);
  bindSearch('gm-userreport-search', renderGmUserReports);
  bindSearch('gm-word-log-search', renderGmWordLog);
  bindSearch('gm-appeal-search', renderGmAppeals);
  // 注意：gm-word-log-clear 按钮已从 HTML 移除（GM 后台为留存日志，不可清空/删除）
  bindWlBatch('gm');
  // 每日 00:00 自动刷新 GM 看板（即使面板当时关闭，定时器也常驻，面板打开时按当前 tab 刷新）
  scheduleDailyRefresh();
  $('gm-group-search-btn').addEventListener('click', gmSearchGroups);
  $('gm-group-search-input').addEventListener('keydown', function (e) { if (e && e.key === 'Enter') gmSearchGroups(); });
  $('gm-title-new-btn').addEventListener('click', function () { openTitleForm(); });
  $('gm-title-close').addEventListener('click', function () { hideModal('gm-title-modal'); });
  $('gm-title-cancel').addEventListener('click', function () { hideModal('gm-title-modal'); });
  $('gm-title-create').addEventListener('click', onTitleSubmit);
  // GM 聊天记录查看器：关闭 / 刷新 / 点背景关闭
  $('gm-chat-close').addEventListener('click', gmCloseChat);
  $('gm-chat-refresh').addEventListener('click', function () { if (gmChatReload) gmChatReload(); });
  $('gm-chat-viewer').addEventListener('click', function (e) { if (e.target === this) gmCloseChat(); });
  $('gm-title-cond').addEventListener('change', function () {
    var isAuto = autoCondTypes().indexOf(this.value) >= 0;
    $('gm-title-days-wrap').hidden = !isAuto;
    setDaysLabel(this.value);
  });

  // 管理员（称号）后台：侧边栏「违禁接收」入口 + 免密面板
  $('admin-violation-open').addEventListener('click', openAdminPanel);
  $('admin-close').addEventListener('click', function () { state.adminPanelOpen = false; hideModal('admin-panel'); });
  $('admin-panel').addEventListener('click', function (e) { if (e.target === this) { state.adminPanelOpen = false; hideModal('admin-panel'); } });
  // 管理员面板：子 tab 切换（周报 / 违禁词记录 / 用户举报 / 禁言申诉）
  function setAdminTabActive(name) {
    ['reports','wordlog','userreports','appeals'].forEach(function (k) {
      var t = $('admin-tab-' + k);
      if (t) {
        if (k === name) t.classList.add('active');
        else t.classList.remove('active');
      }
      var p = $('admin-' + (k === 'reports' ? 'reports' : (k === 'wordlog' ? 'word-log' : k)));
      if (p) p.hidden = (k !== name);
    });
  }
  $('admin-tab-reports').addEventListener('click', function () {
    setAdminTabActive('reports');
    openAdminReports();
  });
  $('admin-tab-wordlog').addEventListener('click', function () {
    setAdminTabActive('wordlog');
    openAdminWordLog();
  });
  $('admin-tab-userreports').addEventListener('click', function () {
    setAdminTabActive('userreports');
    openUserReports();
  });
  $('admin-tab-appeals').addEventListener('click', function () {
    setAdminTabActive('appeals');
    openAdminAppeals();
  });
  // 禁言申诉搜索框（前端过滤，兼容老 WebView）
  var gmAs = $('gm-appeal-search');
  if (gmAs) gmAs.addEventListener('input', renderGmAppeals);
  var admAs = $('admin-appeal-search');
  if (admAs) admAs.addEventListener('input', renderAdminAppeals);
  $('admin-word-log-refresh').addEventListener('click', openAdminWordLog);
  $('admin-report-refresh').addEventListener('click', openAdminReports);
  $('admin-userreport-refresh').addEventListener('click', openUserReports);
  $('admin-appeal-refresh').addEventListener('click', openAdminAppeals);
  $('admin-word-log-clear').addEventListener('click', function () {
    if (!window.confirm('确认清空全部违禁词检测记录？\n仅对你本人隐藏，其他管理员/开发者与 GM 后台均不受影响，且 GM 记录永不删除。')) return;
    this.disabled = true;
    sb.rpc('admin_clear_word_log')
      .then(function (r) {
        if (r.error) throw r.error;
        var n = (r.data === null || r.data === undefined) ? 0 : (r.data || 0);
        toast('已清空违禁词记录' + (n ? ('（' + n + ' 条）') : ''));
        openAdminWordLog();
      })
      .catch(function (e) {
        var m = (e && (e.message || '')) || '';
        if (/ADMIN_FORBIDDEN/.test(m)) { onAdminRevoked(); return; }
        toast('清空失败：' + friendlyError(e));
      })
      .then(function () { this.disabled = false; }.bind(this));
  });
  bindWlBatch('admin');
  bindUrBatch();

  $('settings-avatar-btn').addEventListener('click', function () {
    $('settings-avatar-file').click();
  });

  $('settings-avatar-file').addEventListener('change', function () {
    var file = this.files && this.files[0];
    this.value = '';
    if (!file) return;
    if (file.size > 10 * 1024 * 1024) { toast('头像图片请小于 10 MB'); return; }

    var ext = (file.name.split('.').pop() || 'png').toLowerCase().replace(/[^a-z0-9]/g, '');
    var rand = (window.crypto && crypto.randomUUID) ? crypto.randomUUID()
             : Date.now() + (Math.random() * 1e6 | 0);
    var path = state.uid + '/avatars/' + rand + (ext ? '.' + ext : '');

    var btn = $('settings-avatar-btn');
    btn.disabled = true; btn.textContent = '上传中…';
    sb.storage.from(BUCKET).upload(path, file, { contentType: file.type || 'image/png', upsert: true })
      .then(function (r) {
        if (r.error) throw r.error;
        pendingAvatar = path;
        dropAvatarCache(path);   // v315：解禁（可能是重新上传到同一 path）
        var url = URL.createObjectURL(file);   // 立即本地预览
        var av = $('settings-avatar');
        av.textContent = '';
        av.style.background = 'transparent';
        var old = av.querySelector('img');
        domRemove(old);
        var im = new Image();
        im.className = 'avatar-img';
        im.src = url;
        av.appendChild(im);
        // 头像立即自动保存（与昵称、隐私设置一样，无需「保存」按钮）
        saveSettingsProfile();
      })
      .catch(function (e) { toast(friendlyError(e)); })
      .then(function () { btn.disabled = false; btn.textContent = '更换头像'; });
  });

  $('change-pwd-btn').addEventListener('click', changePassword);
  $('logout-other-devices').addEventListener('click', logoutOtherDevices);

  // 个人设置：所有改动立即自动保存（不再依赖「保存」按钮）
  function saveSettingsProfile() {
    if (!state.profile) return;
    var name = ($('settings-name').value || '').trim();
    if (!name) {
      // 名称不可为空，回填当前昵称并提示
      $('settings-name').value = state.profile.nickname || '';
      toast('名称不能为空');
      return;
    }
    var payload = { nickname: name.slice(0, 20) };
    var hpToggle = $('hide-phone-toggle');
    if (hpToggle) payload.hide_phone = !!hpToggle.checked;
    if (pendingAvatar !== null) payload.avatar_path = pendingAvatar;

    sb.from('profiles').update(payload).eq('id', state.uid)
      .then(function (r) {
        if (r.error) throw r.error;
        state.profile.nickname = name;
        $('me-name').textContent = name;
        if (hpToggle) {
          state.profile.hide_phone = !!hpToggle.checked;
          state.hidePhone = !!hpToggle.checked;
          $('me-phone').textContent = hpToggle.checked ? '手机号已隐藏' : (state.profile.phone || '');
        }
        if (pendingAvatar !== null) {
          state.profile.avatar_path = pendingAvatar;
          pendingAvatar = null;
          // v322：新头像路径必须彻底解禁——loadProfile 首屏并发渲染时，
          // 新图可能因签名往返慢被误判为坏路径（_badPath 持久化 7 天），
          // 导致「提示已保存但头像一直是首字母」。这里清 badpath + 旧签名 + 图片缓存。
          dropAvatarCache(state.profile.avatar_path);
        }
        setAvatar($('me-avatar'), {
          nickname: state.profile.nickname,
          phone: state.profile.phone,
          avatarPath: state.profile.avatar_path
        });
        toast('已保存');
      })
      .catch(function (e) { toast('保存失败：' + friendlyError(e)); });
  }

  // 名称：失焦 / 回车即自动保存
  var snEl = $('settings-name');
  if (snEl) {
    snEl.addEventListener('change', saveSettingsProfile);
    snEl.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); this.blur(); }
    });
  }
  // 隐藏手机号开关：切换即自动保存
  var hpT = $('hide-phone-toggle');
  if (hpT) hpT.addEventListener('change', saveSettingsProfile);

  /* ============================================================
   *  群聊
   * ============================================================ */
  function groupById(id) {
    for (var i = 0; i < state.groups.length; i++) if (state.groups[i].id === id) return state.groups[i];
    return null;
  }
  function friendById(id) {
    for (var i = 0; i < state.friends.length; i++) if (state.friends[i].id === id) return state.friends[i];
    return null;
  }

  function loadGroups() {
    // 逐级降级：avatar_path / pinned / is_admin 列若尚未建立（SQL 未执行），自动退回可用的查询，
    // 保证群列表永远能显示，不会因为缺列整块空掉。
    // 注意：pinned 与 is_admin 在同一 embedded select 中一起取，缺其一即整体降级（老库未跑迁移）。
    function fetchGroups(withAvatar, withExtra) {
      var cols = 'id,name,owner_id' + (withAvatar ? ',avatar_path' : '') +
                 ', group_members(user_id' + (withExtra ? ', pinned, is_admin' : '') + ')';
      return sb.from('groups').select(cols).order('created_at', { ascending: false });
    }
    return fetchGroups(true, true).then(function (r) {
      if (!r.error) return parseGroups(true, true, r);
      var msg = (r.error.message || '') + ' ' + (r.error.details || '') + ' ' + (r.error.hint || '');
      // pinned / is_admin 任一缺失都降级到不取额外列
      if (msg.indexOf('pinned') === -1 && msg.indexOf('is_admin') === -1) throw r.error;
      return fetchGroups(true, false).then(function (r2) {
        if (!r2.error) return parseGroups(true, false, r2);
        // 两列都缺时，第二次查询仍可能报另一个列名，再退到最小集合
        return fetchGroups(false, false).then(function (r3) { return parseGroups(false, false, r3); });
      });
    });
  }

  function parseGroups(withAvatar, withExtra, r) {
    if (r.error) throw r.error;
    state.groups = (r.data || []).map(function (g) {
      var mbrs = (g.group_members || []);
      var members = mbrs.map(function (m) { return m.user_id; });
      var mine = mbrs.filter(function (m) { return m.user_id === state.uid; })[0];
      var pinned = withExtra && mine ? !!mine.pinned : false;
      var admins = {};
      if (withExtra) mbrs.forEach(function (m) { if (m.is_admin) admins[m.user_id] = true; });
      return {
        type: 'group',
        id: g.id,
        name: g.name,
        ownerId: g.owner_id,
        avatar: withAvatar ? (g.avatar_path || null) : null,
        memberIds: members,
        memberCount: members.length,
        iAmOwner: g.owner_id === state.uid,
        iAmAdmin: withExtra ? !!admins[state.uid] : false,
        memberAdmins: admins,
        pinned: pinned,
        remark: state.groupRemarks[g.id] || null
      };
    });
    state.groups.sort(function (a, b) { return (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0); });
    // v303：本次新出现的群（自己建的 / 邀请码入的 / 被别人拉进的）顶到会话列表最前
    trackNewConversations(state.groups.map(function (g) { return g.id; }), 'groups');
    if (state.active && state.active.type === 'group') {
      var fresh = groupById(state.active.id);
      if (fresh) state.active = fresh;
    }
    renderGroups();
    return state.groups;
  }

  function renderGroups() { renderConversations(); }

  function toggleGroupPin(g) {
    sb.rpc('toggle_group_pin', { p_group_id: g.id })
      .then(function (res) {
        if (res && res.error) throw res.error;
        var val = res && res.data !== undefined ? res.data : res;
        g.pinned = !!val;
        if (state.active && state.active.type === 'group' && state.active.id === g.id) state.active.pinned = g.pinned;
        state.groups.sort(function (a, b) { return (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0); });
        renderGroups();
      })
      .catch(function (e) {
        var msg = friendlyError(e);
        if (/pinned|toggle_group_pin|column .* does not exist/i.test(msg)) {
          toast('群置顶功能需要先在 Supabase 运行 20260801_group_pin.sql 迁移');
          return;
        }
        toast(msg);
      });
  }

  function loadGroupMemberProfiles(groupId) {
    return sb.from('group_members').select('user_id, profiles(id,nickname,avatar_path,phone,user_number)')
      .eq('group_id', groupId)
      .then(function (r) {
        if (r.error) return;
        (r.data || []).forEach(function (m) {
          var p = m.profiles;
          if (p) state.profilesById[p.id] = { nickname: p.nickname, avatar_path: p.avatar_path, phone: p.phone, user_number: p.user_number };
        });
      });
  }

  /* ---------- 创建群聊 ---------- */
  function openNewGroup() {
    $('new-group-name').value = '';
    renderFriendPicker($('group-friend-picker'), state.friends, []);
    showModal('new-group-modal');
  }

  function renderFriendPicker(container, friends, excludeIds) {
    container.innerHTML = '';
    if (!friends.length) { container.appendChild(el('div', 'note', '还没有好友')); return; }
    friends.forEach(function (f) {
      if (excludeIds.indexOf(f.id) >= 0) return;
      var label = el('label', 'picker-item');
      var cb = document.createElement('input');
      cb.type = 'checkbox'; cb.value = f.id; cb.className = 'picker-cb';
      var av = el('div', 'avatar sm');
      setAvatar(av, { nickname: f.remark || f.nickname, phone: f.phone, avatarPath: f.avatar });
      var info = el('div', 'info');
      info.appendChild(el('div', 'nm', f.remark || f.nickname));
      info.appendChild(el('div', 'ph', f.phone));
      label.appendChild(cb); label.appendChild(av); label.appendChild(info);
      container.appendChild(label);
    });
  }

  function createGroup() {
    var name = $('new-group-name').value.trim() || ('群聊' + (state.groups.length + 1));
    var checks = $('group-friend-picker').querySelectorAll('input[type=checkbox]:checked');
    if (!checks.length) { toast('至少选择一位好友'); return; }
    var memberIds = [];
    checks.forEach(function (c) { memberIds.push(c.value); });
    var btn = $('new-group-create');
    btn.disabled = true; btn.textContent = '创建中…';
    // 用 security definer 的 create_group RPC 一次性建群+加成员，绕开 RLS 写入限制
    sb.rpc('create_group', { p_name: name, p_member_ids: memberIds })
      .then(function (r) {
        if (r.error) throw r.error;
        var gid = r.data;
        hideModal('new-group-modal');
        return loadGroups().then(function () { return gid; });
      })
      .then(function (gid) {
        var g = groupById(gid);
        if (g) openChat(g);
        toast('群聊已创建');
      })
      .catch(function (e) { toast(friendlyError(e)); })
      .then(function () { btn.disabled = false; btn.textContent = '创建'; });
  }

  /* ---------- 群资料 / 管理 ---------- */
  // null = 本次未改动群图标；'' = 要清除；字符串 = 新的存储路径
  var pendingGroupAvatar = null;

  /* ---------- v296：群聊邀请码 ---------- */
  // 通用复制（优先 Clipboard API，WebView/无 HTTPS 场景回退 execCommand）
  function copyText(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        return navigator.clipboard.writeText(text);
      }
    } catch (e) {}
    return new Promise(function (resolve, reject) {
      try {
        var ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'absolute';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.select();
        ta.setSelectionRange(0, text.length);
        var ok = document.execCommand && document.execCommand('copy');
        document.body.removeChild(ta);
        ok ? resolve() : reject(new Error('COPY_FAIL'));
      } catch (e) { reject(e); }
    });
  }

  function renderGroupInvite(code, enabled, isOwner) {
    var block = $('group-invite-block');
    if (!block) return;
    block.hidden = false;
    var codeEl = $('group-invite-code');
    var copyBtn = $('group-invite-copy');
    var toggleBtn = $('group-invite-toggle');
    var hint = $('group-invite-hint');
    if (enabled && code) {
      codeEl.textContent = code;
      codeEl.classList.remove('off');
      copyBtn.hidden = false;
    } else {
      codeEl.textContent = isOwner ? '未启用' : '群主未启用邀请码';
      codeEl.classList.add('off');
      copyBtn.hidden = true;
    }
    toggleBtn.hidden = !isOwner;
    toggleBtn.textContent = enabled ? '关闭邀请码' : '启用邀请码';
    hint.textContent = enabled
      ? '好友可在「添加好友」搜索框输入此码直接进群（群解散前一直有效）。'
      : '启用后自动生成 8 位邀请码，群解散前可一直使用；关闭再启用仍是同一个码。';
  }

  function loadGroupInvite(g) {
    var block = $('group-invite-block');
    if (!block) return;
    // 后端 SQL 未执行 → 整块隐藏，不影响其它功能
    block.hidden = true;
    sb.rpc('get_group_invite', { p_group_id: g.id })
      .then(function (r) {
        if (r.error) throw r.error;
        var d = (r.data && r.data[0]) || null;
        if (!d) { block.hidden = true; return; }
        renderGroupInvite(d.invite_code, !!d.invite_enabled, !!d.i_am_owner);
      })
      .catch(function () { /* 忽略：后端未升级 */ });
  }

  function toggleGroupInvite() {
    if (!state.active || state.active.type !== 'group') return;
    var g = state.active;
    var btn = $('group-invite-toggle');
    var enable = btn && btn.textContent.indexOf('启用') >= 0;
    var prev = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = '处理中…'; }
    function restore() { if (btn) { btn.disabled = false; btn.textContent = prev; } }
    sb.rpc('set_group_invite', { p_group_id: g.id, p_enable: enable })
      .then(function (r) {
        if (r.error) throw r.error;
        return loadGroupInvite(g);
      })
      .then(function () { toast(enable ? '已启用群邀请码' : '已关闭群邀请码'); })
      .catch(function (e) {
        var m = (e && (e.message || '')) || '';
        if (/NOT_OWNER/.test(m)) toast('只有群主能启用邀请码');
        else if (/PGRST202|does not exist|could not find the function/i.test(m)) toast('请先执行 20260918_group_invite_code.sql');
        else toast('操作失败：' + friendlyError(e));
      })
      .then(restore, restore);
  }

  function copyGroupInvite() {
    var t = ($('group-invite-code') && $('group-invite-code').textContent || '').trim();
    if (!t || t === '—' || t.indexOf('未启用') >= 0) { toast('暂无可复制的邀请码'); return; }
    copyText(t).then(function () { toast('已复制邀请码'); }, function () { toast('复制失败，请长按选择文字复制'); });
  }

  function openGroupInfo() {
    if (!state.active || state.active.type !== 'group') return;
    var g = state.active;
    pendingGroupAvatar = null;
    $('group-info-name').value = g.name;
    $('group-remark').value = state.groupRemarks[g.id] || '';
    // 我的群昵称（对全群成员可见）：优先从已加载的缓存中回填；
    // 若缓存尚未就绪（极快点击），异步补拉一次并在弹窗仍打开时回填，避免显示成空白
    var myGrpNick = state.groupNicknames[g.id] && state.groupNicknames[g.id][state.uid];
    $('group-nickname').value = myGrpNick || '';
    if (!state.groupNicknames[g.id]) {
      loadGroupNicknames(g.id).then(function () {
        if ($('group-info-modal') && $('group-info-modal').classList.contains('open')) {
          var nk = state.groupNicknames[g.id] && state.groupNicknames[g.id][state.uid];
          $('group-nickname').value = nk || '';
        }
      });
    }
    // 群主或群管理员均可改名 / 添加成员；群图标与解散仍仅群主可操作
    var isMgr = g.iAmOwner || g.iAmAdmin;
    $('group-info-name').disabled = !isMgr;
    $('group-name-field').hidden = !isMgr;
    $('group-info-save').hidden = !isMgr;
    $('group-info-add').hidden = !isMgr;
    // 群图标：仅群主可改，非群主只看不改
    setGroupAvatar($('group-info-avatar'), g);
    $('group-avatar-btn').hidden = !g.iAmOwner;
    $('group-avatar-clear').hidden = !g.iAmOwner || !g.avatar;
    // 群主显示「解散群聊」、隐藏「退出群聊」；普通成员 / 管理员反之
    $('group-info-dissolve').hidden = !g.iAmOwner;
    $('group-info-leave').hidden = g.iAmOwner;
    renderMemberList(g);
    refreshGroupMembersOnline(g);
    loadGroupInvite(g);   // v296：群邀请码（失败自动静默隐藏）
    loadTitlesForGroupMembers(g.memberIds).then(function () {
      if ($('group-info-modal') && $('group-info-modal').classList.contains('open')) {
        renderMemberList(g);
      }
    });
    showModal('group-info-modal');
  }

  /* 保存「我的群昵称」：仅改本人在当前群的群昵称，群内成员可见 */
  function saveMyGroupNickname() {
    if (!state.active || state.active.type !== 'group') return;
    var g = state.active;
    var val = $('group-nickname').value.trim();
    var btn = $('group-nickname-save');
    btn.disabled = true; btn.textContent = '保存中…';
    sb.rpc('set_my_group_nickname', { p_group_id: g.id, p_nickname: val })
      .then(function (r) {
        if (r && r.error) throw r.error;
        if (!state.groupNicknames[g.id]) state.groupNicknames[g.id] = {};
        if (val) state.groupNicknames[g.id][state.uid] = val;
        else delete state.groupNicknames[g.id][state.uid];
        // 刷新当前群消息发送者名与成员列表
        refreshGroupNicknameDisplays(g.id);
        toast(val ? ('群昵称已改为「' + val + '」') : '已清除群昵称');
      })
      .catch(function (e) {
        var msg = (e && e.message) || '';
        // 后端 SQL 未执行时，set_my_group_nickname 不存在，给出明确引导
        if (/set_my_group_nickname|does not exist|PGRST202|function .* does not exist/i.test(msg)) {
          toast('群昵称功能需要先在 Supabase 执行 20260806_group_member_nickname.sql');
          return;
        }
        toast(friendlyError(e));
      })
      .then(function () { btn.disabled = false; btn.textContent = '保存群昵称'; });
  }

  function dissolveGroup() {
    if (!state.active || state.active.type !== 'group') return;
    var g = state.active;
    if (!g.iAmOwner) { toast('只有群主能解散群聊'); return; }
    if (!window.confirm('确定要解散「' + g.name + '」吗？\n该操作不可恢复，所有成员和聊天记录将被删除。')) return;
    sb.rpc('dissolve_group', { p_group_id: g.id })
      .then(function (r) {
        if (r.error) throw r.error;
        hideModal('group-info-modal');
        state.active = null;
        state.chatVisible = false;
        $('chat-room').hidden = true;
        $('chat-empty').hidden = false;
        return loadGroups();
      })
      .then(function () { toast('群聊已解散'); })
      .catch(function (e) { toast(friendlyError(e)); });
  }

  function renderMemberList(g) {
    var list = $('group-member-list');
    list.innerHTML = '';
    $('group-member-count').textContent = g.memberIds.length;
    g.memberIds.forEach(function (uid) {
      if (uid !== state.uid) state.activeSenderIds[uid] = 1;   // 群资料成员称号变化也实时同步
      var p = state.profilesById[uid] || { nickname: '用户', phone: '', avatar_path: '' };
      var disp = groupNicknameOf(g.id, uid) || p.nickname || '用户';
      var li = el('li', 'member-item'); li.dataset.uid = uid;
      var av = el('div', 'avatar sm');
      addOnlineDot(av, uid);
      setAvatar(av, { nickname: disp, phone: p.phone, avatarPath: p.avatar_path });
      applyTitleFrame(av, uid);
      var info = el('div', 'info');
      var isAdmin = !!(g.memberAdmins && g.memberAdmins[uid]);
      var tag = (uid === g.ownerId) ? '（群主）'
              : (isAdmin ? '（管理员）' : (uid === state.uid ? '（我）' : ''));
      var nm = el('div', 'nm');
      // v307：文本节点加 .nm-text（nowrap + 省略号），防止窄屏被按钮挤成竖排
      nm.appendChild(el('span', 'nm-text', disp + tag));
      info.appendChild(nm);
      addTitleBadge(nm, uid);
      var on = isOnline(uid);
      info.appendChild(el('div', 'online-status ' + (on ? 'on' : 'off'), on ? '在线' : '离线'));
      li.appendChild(av); li.appendChild(info);
      // v307：操作按钮统一收进 .member-ops 容器，窄屏放不下时整体换行，
      // 不再与昵称抢宽度（之前昵称被 4 个按钮挤成一字一行竖排）
      var ops = el('div', 'member-ops');
      li.appendChild(ops);
      // 转让给群主：仅群主可操作，目标不能是群主 / 自己
      if (g.iAmOwner && uid !== g.ownerId && uid !== state.uid) {
        var tr = el('button', 'mini-ok', '转让'); tr.type = 'button';
        tr.onclick = function () { transferOwner(g, uid); };
        ops.appendChild(tr);
      }
      // 设为 / 取消管理员：仅群主可操作，目标不能是群主 / 自己
      if (g.iAmOwner && uid !== g.ownerId && uid !== state.uid) {
        var admb = el('button', isAdmin ? 'mini-no' : 'mini-ok', isAdmin ? '取消管理员' : '设为管理员');
        admb.type = 'button';
        admb.onclick = function () { setGroupAdmin(g, uid, !isAdmin); };
        ops.appendChild(admb);
      }
      // 移除成员权限：
      //   群主：可移除任何他人（含管理员），不能移除自己
      //   管理员：可移除普通成员，不能移除群主 / 其他管理员 / 自己
      //   普通成员：只能通过底部「退出群聊」退群，无逐人移除权限
      var canRemove = false;
      if (uid !== state.uid) {
        if (g.iAmOwner) canRemove = true;
        else if (g.iAmAdmin && !isAdmin && uid !== g.ownerId) canRemove = true;
      }
      if (canRemove) {
        var rm = el('button', 'mini-no', '移除'); rm.type = 'button';
        rm.onclick = function () { removeMember(g, uid); };
        ops.appendChild(rm);
      }
      // v300：点击成员行（非按钮区域）打开个人主页，主页里有「加好友」——普通成员同样可用
      li.onclick = function (ev) {
        if (ev && ev.target && String(ev.target.tagName) === 'BUTTON') return;
        openProfileById(uid, disp);
      };
      // 群内加好友：非自己、且还不是好友的成员，显示「加好友」
      // v300：此处对「群主 / 管理员 / 普通成员」一视同仁，任何群成员都能把群友加为好友
      if (uid !== state.uid && !friendById(uid)) {
        var af = el('button', 'mini-ok', '加好友'); af.type = 'button';
        af.onclick = function (ev) {
          ev.stopPropagation();
          sendRequest({ id: uid }, af);
        };
        ops.appendChild(af);
      }
      list.appendChild(li);
    });
  }

  // 仅刷新群成员在线点（不重建列表，避免重设按钮事件）
  function updateMemberOnlineDots(g) {
    if (!g) return;
    var list = $('group-member-list');
    if (!list) return;
    var items = list.querySelectorAll('.member-item');
    for (var i = 0; i < items.length; i++) {
      var li = items[i];
      var uid = li.getAttribute('data-uid');
      if (!uid) continue;
      var av = li.querySelector('.avatar');
      if (av) addOnlineDot(av, uid);
      var st = li.querySelector('.online-status');
      if (st) {
        var on = isOnline(uid);
        st.textContent = on ? '在线' : '离线';
        st.className = 'online-status ' + (on ? 'on' : 'off');
      }
    }
  }

  // 拉取群成员 last_active 并刷新在线点（profiles 全员可读，失败静默降级为全离线）
  function refreshGroupMembersOnline(g) {
    if (!g || !g.memberIds || !g.memberIds.length) return;
    sb.from('profiles').select('id, last_active').in('id', g.memberIds)
      .then(function (r) {
        if (r.error) return;
        (r.data || []).forEach(function (p) { state.lastActive[p.id] = p.last_active; });
        updateMemberOnlineDots(g);
      })
      .catch(function () {});
  }

  function removeMember(g, uid) {
    sb.rpc('remove_group_member', { p_group_id: g.id, p_user_id: uid })
      .then(function (r) { if (r.error) throw r.error; toast('已移除成员'); return loadGroups(); })
      .then(function () {
        var ng = groupById(g.id);
        if (ng) { state.active = ng; renderMemberList(ng); renderGroups(); }
      })
      .catch(function (e) { toast(friendlyError(e)); });
  }

  function transferOwner(g, uid) {
    sb.rpc('transfer_group_owner', { p_group_id: g.id, p_new_owner: uid })
      .then(function (r) {
        if (r.error) throw r.error;
        toast('已转让群主');
        return loadGroups();
      })
      .then(function () {
        var ng = groupById(g.id);
        if (ng) { state.active = ng; openGroupInfo(); }
      })
      .catch(function (e) { toast(friendlyError(e)); });
  }

  // 授予 / 剥夺群管理员：仅群主可操作，前端二次确认
  function setGroupAdmin(g, uid, makeAdmin) {
    if (!g || !g.iAmOwner) { toast('只有群主可以管理管理员'); return; }
    var p = state.profilesById[uid] || {};
    var name = groupNicknameOf(g.id, uid) || p.nickname || '该成员';
    var tip = makeAdmin
      ? '将「' + name + '」设为群管理员？\n管理员可添加/移除成员、修改群名称，但不能移除群主。'
      : '取消「' + name + '」的管理员权限？';
    if (!window.confirm(tip)) return;
    sb.rpc('set_group_admin', { p_group_id: g.id, p_user_id: uid, p_is_admin: makeAdmin })
      .then(function (r) { if (r.error) throw r.error; toast(makeAdmin ? '已设为群管理员' : '已取消管理员'); return loadGroups(); })
      .then(function () {
        var ng = groupById(g.id);
        if (ng) { state.active = ng; renderMemberList(ng); }
      })
      .catch(function (e) {
        var msg = (e && e.message) || '';
        if (/set_group_admin|does not exist|PGRST202/i.test(msg)) {
          toast('群管理员功能需要先在 Supabase 执行 20260914_group_admin.sql');
          return;
        }
        toast(friendlyError(e));
      });
  }

  function leaveGroup() {
    if (!state.active || state.active.type !== 'group') return;
    var g = state.active;
    if (g.iAmOwner) { toast('你是群主，请先转让群主再退群'); return; }
    sb.rpc('remove_group_member', { p_group_id: g.id, p_user_id: state.uid })
      .then(function (r) { if (r.error) throw r.error; toast('已退出群聊'); hideModal('group-info-modal'); return loadGroups(); })
      .then(function () {
        state.active = null;
        state.chatVisible = false;
        $('chat-room').hidden = true;
        $('chat-empty').hidden = false;
        renderGroups();
      })
      .catch(function (e) { toast(friendlyError(e)); });
  }

  /* ---------- 群聊按钮事件绑定 ---------- */
  $('new-group-btn').addEventListener('click', openNewGroup);
  $('new-group-create').addEventListener('click', createGroup);
  $('new-group-close').addEventListener('click', function () { hideModal('new-group-modal'); });
  $('new-group-cancel').addEventListener('click', function () { hideModal('new-group-modal'); });
  $('new-group-modal').addEventListener('click', function (e) { if (e.target === this) hideModal('new-group-modal'); });

  /* ---------- 好友申请页面事件绑定 ---------- */
  $('friend-requests-btn').addEventListener('click', openFriendRequestsPage);
  $('fr-page-close').addEventListener('click', closeFriendRequestsPage);
  $('friend-requests-page').addEventListener('click', function (e) { if (e.target === this) closeFriendRequestsPage(); });

  var frAddSearch = $('fr-add-search');
  if (frAddSearch) {
    frAddSearch.addEventListener('input', onFrAddSearch);
    frAddSearch.addEventListener('keydown', function (e) { if (e.key === 'Enter') onFrAddSearch(true); });
  }
  var frAddClear = $('fr-add-clear');
  if (frAddClear) {
    frAddClear.addEventListener('click', clearFrAddSearch);
    frAddClear.addEventListener('touchstart', function (e) { e.preventDefault(); clearFrAddSearch(); }, { passive: false });
  }

  var giCopyBtn = $('group-invite-copy');
  if (giCopyBtn) giCopyBtn.addEventListener('click', copyGroupInvite);
  var giToggleBtn = $('group-invite-toggle');
  if (giToggleBtn) giToggleBtn.addEventListener('click', toggleGroupInvite);

  $('group-info-btn').addEventListener('click', openGroupInfo);
  $('group-info-close').addEventListener('click', function () { hideModal('group-info-modal'); });
  // 注意：#group-info-modal 是 div 不是 <dialog>，没有 close()，必须走 hideModal
  $('group-info-modal').addEventListener('click', function (e) { if (e.target === this) hideModal('group-info-modal'); });
  // 选择群图标：上传到 <uid>/avatars/ 下（沿用个人头像的存储策略），点「保存」才写库
  $('group-avatar-btn').addEventListener('click', function () {
    $('group-avatar-file').click();
  });

  $('group-avatar-clear').addEventListener('click', function () {
    if (!state.active || !state.active.iAmOwner) return;
    pendingGroupAvatar = '';
    setGroupAvatar($('group-info-avatar'), { name: $('group-info-name').value || state.active.name, avatar: null });
    $('group-avatar-clear').hidden = true;
    toast('已恢复默认图标，点「保存」生效');
  });

  $('group-avatar-file').addEventListener('change', function () {
    var file = this.files && this.files[0];
    this.value = '';
    if (!file) return;
    if (!state.active || !state.active.iAmOwner) { toast('只有群主可以修改群图标'); return; }
    if (file.size > 10 * 1024 * 1024) { toast('群图标请小于 10 MB'); return; }

    var ext = (file.name.split('.').pop() || 'png').toLowerCase().replace(/[^a-z0-9]/g, '');
    var rand = (window.crypto && crypto.randomUUID) ? crypto.randomUUID()
             : Date.now() + (Math.random() * 1e6 | 0);
    var path = state.uid + '/avatars/' + rand + (ext ? '.' + ext : '');

    var btn = $('group-avatar-btn');
    btn.disabled = true; btn.textContent = '上传中…';
    sb.storage.from(BUCKET).upload(path, file, { contentType: file.type || 'image/png', upsert: true })
      .then(function (r) {
        if (r.error) throw r.error;
        pendingGroupAvatar = path;
        dropAvatarCache(path);   // v315：同个人头像，重传后允许再次加载
        var url = URL.createObjectURL(file);   // 立即本地预览，不等签名地址
        var av = $('group-info-avatar');
        av.textContent = '';
        av.style.background = 'transparent';
        domRemove(av.querySelector('img'));
        var im = new Image();
        im.className = 'avatar-img';
        im.src = url;
        av.appendChild(im);
        $('group-avatar-clear').hidden = false;
        toast('群图标已选择，点「保存」生效');
      })
      .catch(function (e) { toast(friendlyError(e)); })
      .then(function () { btn.disabled = false; btn.textContent = '更换群图标'; });
  });

  $('group-info-save').addEventListener('click', function () {
    var g = state.active;
    if (!g || (!g.iAmOwner && !g.iAmAdmin)) return;
    var name = $('group-info-name').value.trim();
    if (!name) { toast('群名称不能为空'); return; }
    var gid = g.id;
    var args = { p_group_id: gid, p_name: name };
    // 群图标仅群主可改；管理员改名时不传头像（后端也会忽略）
    if (g.iAmOwner && pendingGroupAvatar !== null) args.p_avatar_path = pendingGroupAvatar;

    var btn = $('group-info-save');
    btn.disabled = true; btn.textContent = '保存中…';
    sb.rpc('update_group', args)
      .then(function (r) {
        if (r.error) throw r.error;
        return null;
      })
      .catch(function (e) {
        // 后端 SQL 还没执行时（update_group 仍是两参数版本），降级：只改群名并提示
        var msg = (e && e.message) || '';
        if (pendingGroupAvatar !== null &&
            (msg.indexOf('p_avatar_path') !== -1 || msg.indexOf('PGRST202') !== -1 ||
             msg.indexOf('does not exist') !== -1)) {
          return sb.rpc('update_group', { p_group_id: gid, p_name: name })
            .then(function (r2) {
              if (r2.error) throw r2.error;
              toast('群图标需要先在 Supabase 执行 20260804_group_avatar.sql');
              return null;
            });
        }
        throw e;
      })
      .then(function () { return loadGroups(); })
      .then(function () {
        pendingGroupAvatar = null;
        var ng = groupById(gid);
        if (ng) {
          if (state.active && state.active.id === gid) state.active = ng;
          $('peer-name').textContent = ng.name;
          setGroupAvatar($('peer-avatar'), ng);
          openGroupInfo();
        }
        toast('已保存');
      })
      .catch(function (e) { toast(friendlyError(e)); })
      .then(function () { btn.disabled = false; btn.textContent = '保存'; });
  });
  $('group-info-leave').addEventListener('click', leaveGroup);
  $('group-nickname-save').addEventListener('click', saveMyGroupNickname);
  $('group-info-dissolve').addEventListener('click', dissolveGroup);

  $('group-info-add').addEventListener('click', function () {
    if (!state.active) return;
    var g = state.active;
    var candidates = state.friends.filter(function (f) { return g.memberIds.indexOf(f.id) < 0; });
    renderFriendPicker($('add-member-picker'), candidates, []);
    showModal('add-member-modal');
  });
  $('add-member-confirm').addEventListener('click', function () {
    if (!state.active) return;
    var g = state.active;
    var checks = $('add-member-picker').querySelectorAll('input[type=checkbox]:checked');
    if (!checks.length) { toast('请选择要添加的好友'); return; }
    var ids = []; checks.forEach(function (c) { ids.push(c.value); });
    sb.rpc('add_group_members', { p_group_id: g.id, p_user_ids: ids })
      .then(function (r) { if (r.error) throw r.error; toast('已添加成员'); hideModal('add-member-modal'); return loadGroups(); })
      .then(function () {
        var ng = groupById(g.id);
        if (ng) { state.active = ng; renderMemberList(ng); renderGroups(); }
      })
      .catch(function (e) { toast(friendlyError(e)); });
  });
  $('add-member-close').addEventListener('click', function () { hideModal('add-member-modal'); });
  $('add-member-cancel').addEventListener('click', function () { hideModal('add-member-modal'); });
  $('add-member-modal').addEventListener('click', function (e) { if (e.target === this) hideModal('add-member-modal'); });

  /* ---------- 统一搜索：搜好友 + 手机号加好友 ---------- */
  $('search-box').addEventListener('input', onUnifiedSearch);
  // 叉按钮：清空输入框并恢复好友/群列表
  function clearSearch() {
    $('search-box').value = '';
    onUnifiedSearch();           // 内部按空值重置结果并恢复列表
    try { $('search-box').focus(); } catch (e) {}
  }
  var _scEl = $('search-clear');
  if (_scEl) {
    _scEl.addEventListener('click', clearSearch);
    // 移动端 WebView 兜底：click 常有延迟/被吞，用 touchstart 直接触发
    _scEl.addEventListener('touchstart', function (e) {
      e.preventDefault(); clearSearch();
    }, { passive: false });
  }

  function sendRequest(user, btn) {
    if (user.id === state.uid) { toast('不能添加自己为好友'); if (btn) btn.disabled = false; return; }
    // 打开「好友申请信息」弹窗，由用户填写留言 / 附图后确认发送
    openFriendRequestModal(user, btn);
  }

  // 好友申请信息：本地预览图（{file, url}），url 为 object URL
  state.frImages = [];

  function openFriendRequestModal(user, btn, prefill) {
    state.pendingRequestUser = user;
    state.pendingRequestBtn = btn || null;
    state.frImages = [];
    $('fr-target-name').textContent = user.nickname || user.phone || '该用户';
    var ta = $('fr-note'); if (ta) ta.value = (prefill && prefill.note) ? prefill.note : '';
    var err = $('fr-error'); if (err) err.hidden = true;
    // 预填已存在的图片（来自撤回的请求），仅复用路径，不再重复上传
    if (prefill && prefill.images && prefill.images.length) {
      prefill.images.forEach(function (p) { state.frImages.push({ path: p, url: '', existing: true }); });
      prefill.images.forEach(function (p, idx) {
        signedUrl(p).then(function (u) { if (u) { state.frImages[idx].url = u; renderFrImagePreviews(); } });
      });
    }
    renderFrImagePreviews();
    showModal('friend-request-modal');
    if (ta) setTimeout(function () { try { ta.focus(); } catch (e) {} }, 60);
  }

  function closeFriendRequestModal() {
    // 释放本地预览 object URL，避免内存泄漏
    (state.frImages || []).forEach(function (img) {
      if (img.url && img.url.indexOf('blob:') === 0) { try { URL.revokeObjectURL(img.url); } catch (e) {} }
    });
    state.frImages = [];
    state.pendingRequestUser = null;
    var btn = state.pendingRequestBtn; state.pendingRequestBtn = null;
    if (btn) btn.disabled = false;
    hideModal('friend-request-modal');
  }

  function renderFrImagePreviews() {
    var grid = $('fr-imgs'); if (!grid) return;
    grid.innerHTML = '';
    (state.frImages || []).forEach(function (img, idx) {
      var cell = el('div', 'fr-img-cell');
      var im = el('img'); im.className = 'fr-thumb'; im.src = img.url; im.alt = '预览';
      im.onclick = function (e) { e.stopPropagation(); openReportPreview(img.url, false); };
      var x = el('button', 'fr-img-x', '×'); x.type = 'button';
      x.onclick = function (e) { e.stopPropagation(); removeFrImage(idx); };
      cell.appendChild(im); cell.appendChild(x);
      grid.appendChild(cell);
    });
    // 末尾“添加图片”格
    var add = el('div', 'fr-img-add', '＋');
    add.onclick = function () { var f = $('fr-file'); if (f) f.click(); };
    grid.appendChild(add);
  }

  function removeFrImage(idx) {
    var img = state.frImages[idx];
    if (img && img.url && img.url.indexOf('blob:') === 0) { try { URL.revokeObjectURL(img.url); } catch (e) {} }
    state.frImages.splice(idx, 1);
    renderFrImagePreviews();
  }

  function onFrFilePicked(inputEl) {
    var files = inputEl.files;
    if (!files) { inputEl.value = ''; return; }
    var maxMb = CFG.MAX_IMAGE_MB || 5;
    for (var i = 0; i < files.length; i++) {
      var f = files[i];
      if (!f.type || f.type.indexOf('image/') !== 0) { toast('仅支持图片'); continue; }
      if (f.size > maxMb * 1024 * 1024) { toast('图片「' + f.name + '」超过 ' + maxMb + ' MB'); continue; }
      state.frImages.push({ file: f, url: URL.createObjectURL(f) });
    }
    inputEl.value = '';
    renderFrImagePreviews();
  }

  // 把选中的本地图片逐张上传到存储桶，返回路径数组（顺序与选择一致）
  function uploadFrImages() {
    var imgs = state.frImages || [];
    var paths = [];
    return Promise.all(imgs.map(function (img) {
      if (img.existing && img.path) { paths.push(img.path); return Promise.resolve(img.path); }
      var file = img.file;
      var ext = (file.name.split('.').pop() || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '');
      var rand = (window.crypto && crypto.randomUUID) ? crypto.randomUUID()
               : Date.now() + '-' + Math.random().toString(36).slice(2);
      var path = state.uid + '/fr-' + rand + (ext ? '.' + ext : '');
      return sb.storage.from(BUCKET).upload(path, file, { contentType: file.type || 'application/octet-stream', upsert: false })
        .then(function (r) {
          if (r.error) throw r.error;
          paths.push(path);
          return path;
        });
    })).then(function () { return paths; });
  }

  function submitFriendRequest() {
    var user = state.pendingRequestUser;
    if (!user) return;
    var note = (($('fr-note') && $('fr-note').value) || '').trim();
    var imgs = state.frImages || [];
    var sendBtn = $('fr-send');
    if (sendBtn) sendBtn.disabled = true;
    if ($('fr-error')) $('fr-error').hidden = true;
    // 先上传图片（如有），再写入好友申请（含留言 / 图片路径）
    uploadFrImages().then(function (paths) {
      return doSendRequest(user, note, paths);
    }).then(function () {
      closeFriendRequestModal();
    }).catch(function (e) {
      toast(friendlyError(e));
      if (sendBtn) sendBtn.disabled = false;
      if ($('fr-error')) { $('fr-error').textContent = friendlyError(e); $('fr-error').hidden = false; }
    });
  }

  // 实际落库好友申请：关系判断 + 写入留言 / 图片。保持原有“已好友/已申请”提示逻辑。
  function doSendRequest(user, note, imagePaths) {
    if (user.id === state.uid) { toast('不能添加自己为好友'); return Promise.resolve(); }
    var payloadNote = note || null;
    var payloadImgs = (imagePaths && imagePaths.length) ? imagePaths : null;
    return sb.from('friendships').select('id,status,requester_id')
      .or('and(requester_id.eq.' + state.uid + ',addressee_id.eq.' + user.id + '),' +
          'and(requester_id.eq.' + user.id + ',addressee_id.eq.' + state.uid + ')')
      .maybeSingle()
      .then(function (r) {
        if (r.error && r.error.code !== 'PGRST116') throw r.error;
        if (r.data) {
          if (r.data.status === 'pending' && r.data.requester_id === state.uid) {
            toast('申请已发出，等待对方同意');
          } else if (r.data.status === 'pending') {
            toast('对方也申请了你，请到「新的好友」里同意');
          } else if (r.data.status === 'accepted') {
            toast('已经是好友了');
          } else {
            // 之前被拒绝过，重新发起（覆盖写入新的留言 / 图片）
            return sb.from('friendships')
              .update({ status: 'pending', request_note: payloadNote, request_images: payloadImgs, updated_at: new Date().toISOString() })
              .eq('id', r.data.id)
              .then(function (u) {
                if (u.error) throw u.error;
                toast('好友申请已发送');
              });
          }
          return null;
        }
        return sb.from('friendships')
          .insert({ requester_id: state.uid, addressee_id: user.id, status: 'pending', request_note: payloadNote, request_images: payloadImgs })
          .then(function (ins) {
            if (ins.error) throw ins.error;
            toast('好友申请已发送');
          });
      });
  }

  // 「好友申请信息」弹窗事件绑定（DOM 已在 body 末尾加载，可直接绑定）
  (function bindFriendRequestModal() {
    var fileEl = $('fr-file');
    if (fileEl) fileEl.addEventListener('change', function (e) { onFrFilePicked(e.target); });
    var sendBtn = $('fr-send');
    if (sendBtn) sendBtn.addEventListener('click', submitFriendRequest);
    var cancelBtn = $('fr-cancel');
    if (cancelBtn) cancelBtn.addEventListener('click', closeFriendRequestModal);
    var closeBtn = $('fr-close');
    if (closeBtn) closeBtn.addEventListener('click', closeFriendRequestModal);
    // 点击遮罩（modal 本身，非卡片）关闭
    var modal = $('friend-request-modal');
    if (modal) modal.addEventListener('click', function (e) {
      if (e.target === modal) closeFriendRequestModal();
    });
  })();

  /* ============================================================
   *  好友码（v243）：通过好友码添加好友 + 个人设置管理
   * ============================================================ */
  // v296：8 位码可能是好友码，也可能是群邀请码 → 先按好友码试，未命中再按群邀请码入群
  function joinGroupByInvite(code) {
    sb.rpc('join_group_by_invite', { p_code: code })
      .then(function (r) {
        if (r.error) throw r.error;
        var d = (r.data && r.data[0]) || {};
        if (d.outcome === 'already_member') toast('你已经是「' + (d.group_name || '该群') + '」的成员了');
        else toast('已加入群聊「' + (d.group_name || '群聊') + '」');
        clearFrAddSearch();
        return loadGroups();
      })
      .catch(function (e) {
        var m = (e && (e.message || '')) || '';
        if (/INVITE_NOT_FOUND/.test(m)) renderFrAddNote('好友码 / 群邀请码无效或已失效');
        else if (/NOT_AUTH/.test(m)) renderFrAddNote('请先登录');
        else if (/PGRST202|does not exist|could not find the function/i.test(m)) renderFrAddNote('入群功能需先执行 20260918_group_invite_code.sql');
        else renderFrAddNote('入群失败：' + friendlyError(e));
      });
  }

  // 在搜索框输入 8 位好友码 → 向对方发起好友申请（临时码会被消耗并自动换新）
  function addFriendByCode(code, allowGroupFallback) {
    var panel = $('fr-add-result');
    if (panel) { panel.hidden = false; panel.innerHTML = '<div class="note">正在通过好友码添加…</div>'; }
    sb.rpc('add_friend_by_code', { p_code: code, p_note: null })
      .then(function (r) {
        if (r.error) throw r.error;
        var d = (r.data && r.data[0]) || {};
        var name = d.target_nickname || '对方';
        var outcome = d.outcome || 'requested';
        if (outcome === 'already_pending') toast('好友申请已发送，等待对方同意');
        else if (outcome === 'they_pending') toast('对方已向你发起申请，请到「新的好友」同意');
        else toast('已向「' + name + '」发送好友申请');
        var box = $('fr-add-search'); if (box) box.value = '';
        if (panel) { panel.innerHTML = ''; panel.hidden = true; }
      })
      .catch(function (e) {
        var m = (e && (e.message || '')) || '';
        if (/CODE_EMPTY/.test(m)) renderFrAddNote('请输入好友码');
        else if (/CODE_NOT_FOUND/.test(m)) {
          // 好友码未命中 → 再尝试当作群邀请码入群
          if (allowGroupFallback) joinGroupByInvite(code);
          else renderFrAddNote('好友码无效或已失效');
        }
        else if (/CANNOT_ADD_SELF/.test(m)) renderFrAddNote('不能添加自己为好友');
        else if (/ALREADY_FRIEND/.test(m)) renderFrAddNote('已经是好友了');
        else if (/NOT_AUTH/.test(m)) renderFrAddNote('请先登录');
        else renderFrAddNote('添加失败：' + friendlyError(e));
        var box = $('fr-add-search'); if (box) box.value = '';
      });
  }

  function renderFrAddNote(text) {
    var panel = $('fr-add-result');
    if (!panel) return;
    panel.hidden = false;
    panel.innerHTML = '';
    panel.appendChild(el('div', 'note', text));
  }

  function clearFrAddSearch() {
    var box = $('fr-add-search');
    if (box) box.value = '';
    var panel = $('fr-add-result');
    if (panel) { panel.innerHTML = ''; panel.hidden = true; }
    try { $('fr-add-search').focus(); } catch (e) {}
  }

  function onFrAddSearch(forceSubmit) {
    var kw = ($('fr-add-search') && $('fr-add-search').value || '').trim();
    var panel = $('fr-add-result');
    if (!panel) return;
    if (!kw) { panel.innerHTML = ''; panel.hidden = true; return; }

    // 11 位手机号优先：直接按手机号查找，绝不被好友码逻辑拦截或清空输入框。
    if (PHONE_RE.test(kw)) {
      panel.hidden = false;
      panel.innerHTML = '<div class="note">正在查找…</div>';
      // 开发者（持有「开发者」称号）可突破 hide_phone 限制，按手机号找到并添加隐藏手机号的用户；
      // 普通用户保持隐私过滤，无法搜到隐藏手机号的用户。
      // 开发者走 SECURITY DEFINER RPC（绕过 RLS），普通用户仍受 hide_phone=false 过滤。
      var searchPromise;
      if (state.isDev) {
        searchPromise = sb.rpc('search_user_by_phone_for_dev', { p_phone: kw }).then(function (r) {
          if (r.error) throw r.error;
          return { data: (r.data && r.data[0]) || null, error: null };
        });
      } else {
        searchPromise = sb.from('profiles')
          .select('id,phone,nickname,avatar_path,hide_phone')
          .eq('phone', kw)
          .eq('hide_phone', false)
          .maybeSingle();
      }
      searchPromise
        .then(function (r) {
          if (r.error) { renderFrAddNote('查找失败：' + friendlyError(r.error)); return; }
          panel.innerHTML = '';
          if (!r.data) {
            renderFrAddNote('没有找到该手机号的用户，可能还没注册。');
            return;
          }
          if (r.data.id === state.uid) { renderFrAddNote('不能添加自己为好友'); return; }
          if (state.friends.some(function (f) { return f.id === r.data.id; })) {
            renderFrAddNote('「' + (r.data.nickname || r.data.phone) + '」已经是你的好友');
            return;
          }
          var row = makeResultRow(r.data);
          var add = el('button', 'btn-mini', '加为好友');
          add.style.padding = '6px 12px';
          add.onclick = function (ev) { ev.stopPropagation(); sendRequest(r.data, add); };
          row.appendChild(add);
          panel.appendChild(row);
          panel.hidden = false;
        })
        .catch(function (e) { renderFrAddNote('查找失败：' + friendlyError(e)); });
      return;
    }

    var fcCode = kw.toLowerCase();
    // 好友码为 8 位 [a-z0-9]。纯数字 8 位会与「正在输入的手机号前缀」冲突，
    // 故仅当包含字母时才在输入时自动提交；纯数字 8 位需回车（forceSubmit）显式提交，
    // 这样既保留好友码自动添加，又不会在输手机号到一半时被误判并清空输入框。
    if (/^[a-z0-9]{8}$/.test(fcCode)) {
      if (/[a-z]/.test(fcCode) || forceSubmit) {
        addFriendByCode(fcCode, true);
      } else {
        renderFrAddNote('继续输入到 11 位即按手机号查找；若这是纯数字好友码，按回车添加');
      }
      return;
    }

    panel.innerHTML = '';
    panel.hidden = true;
  }

  // 读取并渲染本人好友码
  function loadMyCodes() {
    sb.rpc('get_my_codes').then(function (r) {
      if (r.error) return;
      var d = (r.data && r.data[0]) || {};
      var perm = d.perm_code, temp = d.temp_code, useTemp = !!d.use_temp;
      var codeEl = $('fc-code-text');
      var regen = $('fc-regen');
      var tempHint = $('fc-temp-hint');
      if (useTemp) {
        if ($('fc-mode-temp')) $('fc-mode-temp').checked = true;
        if (codeEl) codeEl.textContent = temp || '（生成中…）';
        if (regen) regen.hidden = false;
        if (tempHint) tempHint.hidden = false;
      } else {
        if ($('fc-mode-perm')) $('fc-mode-perm').checked = true;
        if (codeEl) codeEl.textContent = perm || '—';
        if (regen) regen.hidden = true;
        if (tempHint) tempHint.hidden = true;
      }
    }).catch(function () {});
  }

  // 永久 / 临时 切换
  function onFcModeChange() {
    var useTemp = !!($('fc-mode-temp') && $('fc-mode-temp').checked);
    sb.rpc('set_use_temp_code', { p_val: useTemp }).then(function (r) {
      if (r.error) { toast(friendlyError(r.error)); return; }
      loadMyCodes();
      toast(useTemp ? '已切换为临时好友码' : '已切换为永久好友码');
    }).catch(function (e) { toast(friendlyError(e)); });
  }

  // 复制当前好友码
  function copyFcCode() {
    var t = ($('fc-code-text') && $('fc-code-text').textContent) || '';
    if (!t || t === '—' || t === '（生成中…）') { toast('暂无可复制的好友码'); return; }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(t).then(function () { toast('已复制好友码'); })
        .catch(function () { toast('复制失败，请手动选择'); });
    } else {
      toast('当前环境不支持自动复制');
    }
  }

  // 换一个临时好友码
  function regenFcCode() {
    sb.rpc('regen_temp_code').then(function (r) {
      if (r.error) { toast(friendlyError(r.error)); return; }
      loadMyCodes();
      toast('已生成新的临时好友码');
    }).catch(function (e) { toast(friendlyError(e)); });
  }

  /* ============================================================
   *  会话与消息
   * ============================================================ */
  /* 从数据库计算离线 / 跨设备未读：登录与实时重连时调用。
     把各会话未读数（来自 get_my_unread，按已读游标计算）写入 state.unread 并重绘。
     注意：若当前正打开某个聊天，强制跳过该会话，避免 mark 尚未持久化完成时又被刷回红点。 */
  function loadUnreadFromDb() {
    if (!state.uid) return Promise.resolve();
    return sb.rpc('get_my_unread').then(function (r) {
      if (r.error) return;
      var map = {};
      (r.data || []).forEach(function (row) {
        if (row.cnt > 0) map[row.peer_id] = Number(row.cnt);
      });
      // 当前已打开且正在看的会话：不应被 get_my_unread 重新标记为未读
      if (state.active && state.chatVisible && state.active.id) delete map[state.active.id];
      // v308：已读游标正在推进（RPC 还没返回）的会话，DB 里可能仍是旧游标，
      // 跳过它们，避免刚看过 / 刚离开的会话被回弹成未读（滞后红点 + 滞后提示的根源）。
      Object.keys(map).forEach(function (pid) {
        if (_markInFlight[pid]) delete map[pid];
      });
      // v308：本次已经算作「无未读」的会话 → 清掉离线提示去重标记，
      // 之后对方再发新消息仍能重新弹出提示（旧逻辑一旦弹过就永久静音）。
      if (state._offlineNotified) {
        Object.keys(state._offlineNotified).forEach(function (pid) {
          if (!map[pid]) delete state._offlineNotified[pid];
        });
      }
      state.unread = map;
      // 红点与“浮顶置前”必须同源校准：弱网下实时推送常丢事件，未读靠本次 DB 重连校准，
      // 若不一并置 convTs，就会出现「只多红点、会话却排在后面」。给有未读的会话打上最新浮顶时间戳，
      // 让它们随红点一起浮到最前（已浮动且时间戳更新的会话不受影响）。
      Object.keys(map).forEach(function (pid) {
        bumpConvTs(pid);
      });
      renderConversations();
      // 离线/跨设备未读：上线（登录或实时重连）后，对 DB 算出的未读会话补弹一次性提示。
      // realtime 的 INSERT 事件不会回放断线期间的消息，所以离线消息原本没有 toast，
      // 这里用已读游标重算出的未读 map 补上「上线提示」。
      notifyOfflineUnread(map);
    }).catch(function () {});
  }

  /* ------------------------------------------------------------
   *  v308：已读游标（conversation_reads）推进工具
   *  ------------------------------------------------------------
   *  旧逻辑只在 openChat() 时把游标推到 now() 一次，之后在该会话里聊多久都不再更新。
   *  于是「已经看过的消息」在 DB 里仍算未读；一旦切到别的会话，实时重连触发
   *  loadUnreadFromDb() 按游标重算，就会把这些旧消息重新算成未读 —— 表现为
   *  「刚聊完切走，反而提示刚才那位 / 那个群有新消息」（滞后提示 + 滞后红点）。
   *  修复两件事：
   *    ① 会话内看到新消息（实时 / 兜底轮询 / 自己发出）时节流推进游标；
   *    ② 离开会话（切到别人、退出聊天页）时立即推一次。
   * ------------------------------------------------------------ */
  var _markInFlight = {};      // { peerId: bool }  RPC 是否还在路上
  var _markLastAt = {};        // { peerId: ts }    上次推进时间（节流用）
  var _markTimer = null;       // 待执行的尾随推进

  // 立即把某个会话的游标推到 now()（不节流，用于「离开会话」这种必须落库的时刻）
  function markReadNow(peerId, isGroup) {
    if (!state.uid || !peerId) return Promise.resolve();
    _markLastAt[peerId] = Date.now();
    _markInFlight[peerId] = true;
    var done = function () { _markInFlight[peerId] = false; };
    try {
      return sb.rpc('mark_conversation_read', { p_peer: peerId, p_is_group: !!isGroup })
        .then(done, done);
    } catch (e) {
      done();
      return Promise.resolve();
    }
  }

  // 当前正在看的会话推进游标。
  // 用「有尾随的防抖」而不是简单节流：节流会把窗口内到达的那条消息漏掉
  // （游标停在上一次推进时刻，中间的消息仍算未读），防抖保证窗口结束后一定再推一次，
  // 最终游标必然覆盖到最新一条。force=true 用于离开会话等必须立刻落库的时刻。
  function markActiveRead(force) {
    var p = state.active;
    if (!p || !state.uid || !state.chatVisible) return;
    if (force) {
      if (_markTimer) { clearTimeout(_markTimer); _markTimer = null; }
      markReadNow(p.id, p.type === 'group');
      return;
    }
    if (_markTimer) return;                 // 已有待执行的推进，合并到那一次
    var last = _markLastAt[p.id] || 0;
    var wait = 1200 - (Date.now() - last);
    if (wait < 0) wait = 0;
    _markTimer = setTimeout(function () {
      _markTimer = null;
      var q = state.active;
      if (q && state.uid && state.chatVisible) markReadNow(q.id, q.type === 'group');
    }, wait);
  }

  // 离开某个会话：记录「已经看到哪条消息为止」并立刻推游标。
  // seenTs 用服务端 created_at（不是本地 Date.now()），避免手机时钟偏差导致误判。
  function markLeftRead(p) {
    if (!p || !p.id) return;
    if (!state.leftSeenTs) state.leftSeenTs = {};
    state.leftSeenTs[p.id] = (state.seenTsByPeer && state.seenTsByPeer[p.id]) || 0;
    markReadNow(p.id, p.type === 'group');
  }

  // 实时事件迟到判定：一条「非当前会话」的新消息，如果它在我们离开该会话之前就已经
  // 生成（created_at <= 离开时已显示到的最新消息时间），说明服务端游标已把它算作已读，
  // 事件只是迟到 —— 不能再计未读、不能弹提示，否则就是「刚聊完却提示有新消息」。
  function staleSeenMessage(m, pid) {
    if (!pid || !m || !m.created_at) return false;
    var ct = new Date(m.created_at).getTime();
    if (!ct) return false;
    var upto = (state.leftSeenTs && state.leftSeenTs[pid]) || 0;
    return upto > 0 && ct <= upto;
  }

  // 离线未读提示：用队列顺序弹，避免 toast() 直接覆盖文本导致只显示最后一条。
  var _toastQ = [];
  var _toastQrunning = false;
  function toastEnqueue(msg, ms) {
    _toastQ.push({ msg: msg, ms: ms || 2600 });
    if (!_toastQrunning) { _toastQrunning = true; _runToastQ(); }
  }
  function _runToastQ() {
    if (_toastQ.length === 0) { _toastQrunning = false; return; }
    var it = _toastQ.shift();
    toast(it.msg, it.ms);
    setTimeout(_runToastQ, it.ms + 350);
  }
  function peerDisplayName(pid) {
    var g = groupById(pid);
    if (g) return g.name;
    var f = friendById(pid);
    if (f) return f.nickname || f.remark || displayName(f);
    return '有人';
  }
  function notifyOfflineUnread(map) {
    if (!state._offlineNotified) state._offlineNotified = {};
    var items = [];
    Object.keys(map || {}).forEach(function (pid) {
      if (pid === (state.active && state.active.id)) return;     // 正在看的会话不弹
      if (state._offlineNotified[pid]) return;                   // 本次在线会话已弹过
      state._offlineNotified[pid] = true;
      items.push({ pid: pid, cnt: map[pid] });
    });
    if (items.length === 0) return;
    // 单/少量会话：逐条显示「昵称 发来 N 条新消息」；会话很多时汇总一条，避免刷屏
    if (items.length <= 3) {
      items.forEach(function (it) {
        toastEnqueue(peerDisplayName(it.pid) + ' 发来 ' + it.cnt + ' 条新消息');
      });
      return;
    }
    var total = items.reduce(function (s, x) { return s + x.cnt; }, 0);
    toastEnqueue('你有 ' + total + ' 条新消息（来自 ' + items.length + ' 个会话）');
  }

  function openChat(peer) {
    // 先落库上一个会话可能尚未 debounce 落库的草稿，避免切走后丢失
    flushDraft();
    // 切换会话时清除引用状态，避免引用残留到另一个会话
    clearQuote();
    // v308：离开上一个会话前，先把它的已读游标推到 now()。
    // 不做这一步的话，刚才在旧会话里明明已经看过的消息在 DB 里仍是未读，
    // 切走后只要实时重连触发 loadUnreadFromDb() 重算，就会滞后弹出
    // 「刚聊完的那个人 / 那个群有新消息」。
    var _prevActive = state.active;
    if (_prevActive && _prevActive.id && (!peer || _prevActive.id !== peer.id)) {
      markLeftRead(_prevActive);
    }
    var isGroup = peer.type === 'group';
    state.active = peer;
    state.activeSenderIds = {};   // 重置称号关心范围，进入新会话后由消息/成员重新填充
    // 恢复“本会话”的草稿到输入框（跨设备 / 退出网页后仍在）
    var dInp = $('msg-input');
    if (dInp) {
      var draftTxt = getDraft(peer.id, isGroup);
      dInp.value = draftTxt || '';
      fitTextarea(dInp);
    }

    if (state.recallTimer) { clearInterval(state.recallTimer); state.recallTimer = null; }
    delete state.unread[peer.id];
    // 打开会话后清除其离线提示去重标记，下次离线再来新消息仍能重新提示
    if (state._offlineNotified) delete state._offlineNotified[peer.id];
    // 把已读游标推到 now()：服务端据此不再把该会话旧消息算作未读，跨设备同步生效。
    // mark 成功后再清一次红点并渲染，保证即使 loadUnreadFromDb 在 mark 完成前跑过，
    // 也能在游标持久化后正确去掉红点。
    setTimeout(function () {
      try {
        sb.rpc('mark_conversation_read', { p_peer: peer.id, p_is_group: isGroup })
          .then(function () {
            delete state.unread[peer.id];
            if (isGroup) renderGroups(); else renderFriends();
          }).catch(function () {});
      } catch (e) {}
    }, 0);
    // 注意：仅“收到消息”或“发送消息”才把会话前置（见下方发送处与实时接收处），
    // 点击打开查看不再触发前置，避免一进对话框就打乱列表顺序。
    if (isGroup) renderGroups(); else renderFriends();

    $('chat-empty').hidden = true;
    $('chat-room').hidden = false;
    state.chatVisible = true;
    document.querySelector('.app-view').classList.add('show-chat');

    $('peer-name').textContent = isGroup ? groupDisplayName(peer) : displayName(peer);
    var peerPhoneText;
    if (isGroup) {
      peerPhoneText = peer.memberCount + ' 位成员';
    } else {
      peerPhoneText = peer.hide_phone ? '手机号已隐藏' : peer.phone;
      if (isOnline(peer.id)) peerPhoneText += ' · 在线';
    }
    $('peer-phone').textContent = peerPhoneText;

    var av = $('peer-avatar');
    if (isGroup) {
      // 清掉上一位好友遗留的称号头像框（boxShadow / 开发者框 / 管理员角标）
      av.style.boxShadow = '';
      av.style.border = '';
      if (av.classList) { av.classList.remove('dev-frame'); av.classList.remove('avatar-admin'); }
      setGroupAvatar(av, peer);
    } else {
      setAvatar(av, { nickname: peer.remark || peer.nickname, phone: peer.phone, avatarPath: peer.avatar });
      addOnlineDot(av, peer.id);
      applyTitleFrame(av, peer.id);
      addTitleBadge($('peer-name'), peer.id);
      // 进入会话时若对方称号尚未加载，主动拉一次并在完成后刷新聊天头，
      // 避免「初次打开聊天头不显示开发者框 / 称号实时同步后聊天头不更新」
      if (!state.titlesMap || !state.titlesMap[peer.id]) {
        reloadTitleFor(peer.id);
      }
    }

    var rb = $('peer-remark-btn');
    if (rb) {
      rb.hidden = false;
      // 群聊：打开群资料弹窗（内含「我的群备注」）；好友：直接编辑备注
      rb.onclick = isGroup ? openGroupInfo : function () { editRemark(peer); };
    }
    // v299：亲密关系入口（「备注」旁边，仅 1:1 好友可用）
    var pb = $('peer-bond-btn');
    if (pb) { pb.hidden = isGroup; if (!isGroup) pb.onclick = function () { openBondModal(peer); }; }
    var db = $('peer-del-btn');
    if (db) { db.hidden = isGroup; if (!isGroup) db.onclick = function () { deleteFriend(peer); }; }
    var cb = $('peer-clear-btn');
    if (cb) { cb.hidden = isGroup; if (!isGroup) cb.onclick = function () { openClearModal(peer); }; }
    $('group-info-btn').hidden = !isGroup;

    // 举报按钮：聊天页内显示在「备注」左侧，1:1 与群聊均可用
    var rpb = $('peer-report-btn');
    if (rpb) { rpb.hidden = false; rpb.onclick = openReportModal; }

    var box = $('messages');
    box.innerHTML = '';
    state.activeMessages = [];   // 重置当前会话消息缓存，供举报选择器使用
    box.appendChild(el('div', 'day-sep', '加载中…'));

    if (isGroup) {
      loadGroupMemberProfiles(peer.id);
      // 拉取群内昵称（对全群可见），加载完后刷新当前群消息发送者名
      loadGroupNicknames(peer.id).then(function () { refreshGroupNicknameDisplays(peer.id); });
    }

    // v285：消息加载失败不再只弹 toast（会永远卡在「加载中…」），
    // 自动重试 2 次，仍失败就在聊天区给出明确错误 + 重试按钮
    function loadActiveMessages(p, box, attempt) {
      var query = sb.from('messages')
        .select('*, sender:profiles!messages_sender_id_fkey(id,nickname,avatar_path)');
      if (p.type === 'group') {
        query = query.eq('group_id', p.id);
      } else {
        query = query.or('and(sender_id.eq.' + state.uid + ',receiver_id.eq.' + p.id + '),' +
                          'and(sender_id.eq.' + p.id + ',receiver_id.eq.' + state.uid + ')');
      }
      query.order('created_at', { ascending: false }).limit(LIMIT)
        .then(function (r) {
          if (r.error) throw r.error;
          if (!state.active || state.active.id !== p.id) return;
          box.innerHTML = '';
          var rows = (r.data || []).slice().reverse();
          var lastDay = null;
          rows.forEach(function (m) {
            var node = null;
            // v285：单条消息渲染异常只降级该条，绝不拖垮整个会话
            try { node = renderMessage(m); } catch (re) {
              try {
                node = el('div', 'msg ' + (m.sender_id === state.uid ? 'out' : 'in'));
                var fb = el('div', 'bubble'); fb.textContent = m.content || '[消息渲染失败]';
                node.appendChild(fb);
                node.appendChild(el('div', 'msg-time', fmtTime(m.created_at)));
              } catch (e2) { node = null; }
            }
            if (!node) return; // 本端已删除的消息不渲染，也不生成日期分隔
            var k = dayKey(m.created_at);
            if (k !== lastDay) { box.appendChild(el('div', 'day-sep', dayLabel(m.created_at))); lastDay = k; }
            box.appendChild(node);
          });
          // 若全部消息都已本端删除（如刚清空），给出空态提示，避免一片空白像出错
          if (!box.querySelector('.msg')) {
            box.appendChild(el('div', 'day-sep', EMPTY_TIP));
          }
          // 缓存当前会话消息（供举报选择器筛选「信息/图片/视频」），剔除本端已删除
          state.activeMessages = rows.filter(function (m) {
            return !(m.deleted_by && m.deleted_by.indexOf(state.uid) >= 0);
          });
          // 记录当前会话所有发言者，供「称号实时同步」关心范围使用（群聊成员互相可见对方称号变化）
          rows.forEach(function (m) { if (m.sender_id) state.activeSenderIds[m.sender_id] = 1; });
          scrollBottom();
          // 消息加载完成、titlesMap 已就绪，再次确认聊天头称号（兜底同步段过早渲染的情况）
          var ha = $('peer-avatar'); if (ha) applyTitleFrame(ha, p.id);
          addTitleBadge($('peer-name'), p.id);
          // 记录当前会话已渲染消息的最大时间戳，供兜底轮询拉取「差量新消息」
          state.lastSeenTs = rows.reduce(function (mx, x) {
            var t = x.created_at ? new Date(x.created_at).getTime() : 0;
            return t > mx ? t : mx;
          }, 0);
          if (state.recallTimer) clearInterval(state.recallTimer);
          state.recallTimer = setInterval(refreshRecallButtons, 15000);
        })
        .catch(function (e) {
          if (!state.active || state.active.id !== p.id) return;
          if ((attempt || 0) < 2) {
            setTimeout(function () {
              if (state.active && state.active.id === p.id) loadActiveMessages(p, box, (attempt || 0) + 1);
            }, 1200);
            return;
          }
          box.innerHTML = '';
          box.appendChild(el('div', 'day-sep', '消息加载失败：' + friendlyError(e)));
          var retry = el('button', 'sq-btn', '重试');
          retry.type = 'button';
          retry.style.margin = '10px auto';
          retry.style.display = 'block';
          retry.onclick = function () {
            box.innerHTML = '';
            box.appendChild(el('div', 'day-sep', '加载中…'));
            loadActiveMessages(p, box, 0);
          };
          box.appendChild(retry);
          toast(friendlyError(e));
        });
    }
    loadActiveMessages(peer, box, 0);
  }

  $('back-btn').addEventListener('click', function () {
    // v308：退出聊天页（回到会话列表）前，把当前会话立刻标为已读，
    // 避免刚看过的消息在回到列表后被重算成未读、滞后弹提示
    markLeftRead(state.active);
    state.chatVisible = false;
    document.querySelector('.app-view').classList.remove('show-chat');
  });

  // 聊天页点击好友头像 → 打开个人主页（群聊不触发）
  $('peer-avatar').addEventListener('click', function () {
    if (state.active && state.active.type !== 'group') openProfile(state.active);
  });
  $('profile-close').addEventListener('click', function () { hideModal('profile-modal'); });

  // 个人主页：显示昵称、手机号、拥有称号
  function openProfile(peer) {
    var av = $('profile-avatar');
    setAvatar(av, { nickname: peer.remark || peer.nickname, phone: peer.phone, avatarPath: peer.avatar });
    applyTitleFrame(av, peer.id);
    $('profile-name').textContent = displayName(peer);
    if (peer.hide_phone) {
      $('profile-phone').textContent = '对方已隐藏手机号';
    } else {
      $('profile-phone').textContent = peer.phone || '未绑定手机号';
    }

    var _uno = (peer.user_number != null) ? peer.user_number
             : (state.profilesById[peer.id] && state.profilesById[peer.id].user_number);
    $('profile-no').textContent = (_uno != null) ? ('用户编号 #' + _uno) : '未分配编号';

    // v300：个人主页「加好友」——任何场景都可用（群聊内点成员进来同样可直接加，不区分群主/管理员）
    var pa = $('profile-actions'), paf = $('profile-add-friend');
    if (pa && paf) {
      var isSelfProf = peer.id === state.uid;
      var isFriendProf = !!friendById(peer.id);
      pa.hidden = isSelfProf || isFriendProf;
      if (!pa.hidden) {
        paf.textContent = '加好友';
        paf.onclick = function () {
          hideModal('profile-modal');
          sendRequest(peer, null);
        };
      }
    }

    // v299：亲密关系横幅（仅绑定双方可见）
    var pbd = $('profile-bond');
    if (pbd) {
      var cached = state.bondMap[peer.id];
      pbd.hidden = false;
      if (cached) { renderBondBanner(pbd, cached); }
      else { pbd.innerHTML = ''; pbd.appendChild(el('div', 'bond-loading', '')); }
      sb.rpc('bond_status', { p_user_id: peer.id })
        .then(function (r) {
          if (r.error) throw r.error;
          var d = (r.data && r.data[0]) || {};
          if (d.bond_type) {
            renderBondBanner(pbd, { bond_type: d.bond_type, icon: d.icon, color: d.color, intimacy: d.intimacy, bound_at: d.bound_at });
          } else if (d.request_id) {
            pbd.innerHTML = '';
            pbd.appendChild(el('div', 'bond-pending-tip',
              d.pending_in ? '对方申请与你绑定「' + d.request_type + '」，可在聊天页「关系」按钮中处理'
                           : '已向对方发送「' + d.request_type + '」绑定申请，等待对方通过'));
          } else {
            pbd.hidden = true;
          }
        })
        .catch(function () { if (!cached) pbd.hidden = true; });
    }

    showModal('profile-modal');

    var box = $('profile-titles');
    box.innerHTML = '<div class="title-loading">加载中…</div>';
    sb.rpc('get_user_titles', { p_user_id: peer.id })
      .then(function (r) {
        if (r.error) throw r.error;
        var rows = r.data || [];
        if (!rows.length) {
          box.innerHTML = '';
          box.appendChild(el('div', 'profile-empty', '暂无称号'));
          return;
        }
        box.innerHTML = '';
        rows.forEach(function (t) {
          var row = el('div', 'profile-title');
          var dot = el('span', 'dot');
          dot.style.background = t.frame_color || '#ffd700';
          row.appendChild(dot);
          var main = el('div', 'pt-main');
          main.appendChild(el('div', 'tn', t.name));
          if (t.description) main.appendChild(el('div', 'td', t.description));
          // 获得时间与来源
          var meta = el('div', 'pt-meta');
          meta.appendChild(el('span', 'pt-time', '获得于 ' + fmtDateTime(t.granted_at)));
          meta.appendChild(el('span', 'src', t.source === 'auto' ? '自动获得' : '授予'));
          main.appendChild(meta);
          row.appendChild(main);
          box.appendChild(row);
        });
      })
      .catch(function () {
        box.innerHTML = '';
        box.appendChild(el('div', 'profile-empty', '称号加载失败'));
      });
  }

  /* ============================================================
   *  v299：亲密关系绑定
   *  聊天页「关系」按钮 → 发申请 → 对方通过 → 绑定；每次单聊消息 +1 亲密度（触发器）
   *  数据仅绑定双方可见（RLS + bond_* RPC）；GM 后台「关系绑定」页可强制绑定/解除/管理
   * ============================================================ */

  // 拉取我的全部绑定 + 收到的申请（好友列表徽标 / 新申请 toast）
  function refreshBonds(first) {
    if (!sb || !state.uid) return;
    var prevIn = (state.bondPendingIn || []).length;
    var p1 = sb.rpc('bond_my_bonds').then(function (r) {
      if (r.error) throw r.error;
      var map = {};
      (r.data || []).forEach(function (b) { map[b.other_id] = b; });
      state.bondMap = map;
    });
    var p2 = sb.rpc('bond_pending_in').then(function (r) {
      if (r.error) throw r.error;
      state.bondPendingIn = r.data || [];
    });
    return Promise.all([p1, p2])
      .then(function () {
        renderFriends();
        if (!first && state.bondPendingIn.length > prevIn) {
          toast('收到一条亲密关系绑定申请 💞');
        }
        if (state.bondModalOpen && state.bondTarget) renderBondModalBody();
      })
      .catch(function () { /* 后端未升级：静默降级，不显示关系 */ });
  }

  function loadBondTypes() {
    if (state.bondTypes && state.bondTypes.length) return Promise.resolve(state.bondTypes);
    return sb.rpc('bond_list_types').then(function (r) {
      if (r.error) throw r.error;
      state.bondTypes = r.data || [];
      return state.bondTypes;
    });
  }

  /* ---------- 聊天页「关系」弹窗 ---------- */
  function openBondModal(peer) {
    state.bondTarget = peer;
    state.bondModalOpen = true;
    var t = $('bond-title');
    if (t) t.textContent = '与 ' + displayName(peer) + ' 的关系';
    showModal('bond-modal');
    renderBondModalBody();
  }
  function closeBondModal() {
    state.bondModalOpen = false;
    state.bondTarget = null;
    hideModal('bond-modal');
  }

  function bondSqlMissing(box) {
    box.innerHTML = '';
    box.appendChild(el('div', 'bond-empty', '需先在 Supabase 执行 20260919_close_bond.sql'));
  }

  function renderBondModalBody() {
    var body = $('bond-body');
    if (!body || !state.bondTarget) return;
    var peer = state.bondTarget;
    body.innerHTML = '';
    body.appendChild(el('div', 'bond-empty', '加载中…'));
    sb.rpc('bond_status', { p_user_id: peer.id })
      .then(function (r) {
        if (r.error) throw r.error;
        if (!state.bondTarget || state.bondTarget.id !== peer.id) return;
        var d = (r.data && r.data[0]) || {};
        body.innerHTML = '';
        if (d.bond_type) {
          renderBondBanner(body, { bond_type: d.bond_type, icon: d.icon, color: d.color, intimacy: d.intimacy, bound_at: d.bound_at }, true);
          return;
        }
        if (d.request_id) {
          var tip = el('div', 'bond-pending-tip',
            d.pending_in ? ('对方申请与你绑定「' + d.request_type + '」，通过后将正式建立关系')
                         : ('已向对方发送「' + d.request_type + '」绑定申请，等待对方通过'));
          body.appendChild(tip);
          var row = el('div', 'bond-actions');
          if (d.pending_in) {
            var ok = el('button', 'bond-btn bond-btn-ok', '同意绑定'); ok.type = 'button';
            ok.onclick = function () {
              sb.rpc('bond_respond', { p_request_id: d.request_id, p_accept: true })
                .then(function (rr) { if (rr.error) throw rr.error; toast('已建立「' + d.request_type + '」关系 💞'); refreshBonds(false); renderBondModalBody(); })
                .catch(bondHandleErr);
            };
            var no = el('button', 'bond-btn bond-btn-no', '拒绝'); no.type = 'button';
            no.onclick = function () {
              sb.rpc('bond_respond', { p_request_id: d.request_id, p_accept: false })
                .then(function (rr) { if (rr.error) throw rr.error; toast('已拒绝'); refreshBonds(false); renderBondModalBody(); })
                .catch(bondHandleErr);
            };
            row.appendChild(ok); row.appendChild(no);
          } else {
            var cancel = el('button', 'bond-btn bond-btn-no', '撤回申请'); cancel.type = 'button';
            cancel.onclick = function () {
              sb.rpc('bond_cancel', { p_user_id: peer.id })
                .then(function (rr) { if (rr.error) throw rr.error; toast('已撤回申请'); refreshBonds(false); renderBondModalBody(); })
                .catch(bondHandleErr);
            };
            row.appendChild(cancel);
          }
          body.appendChild(row);
          return;
        }
        // 未绑定：展示可选关系类型
        loadBondTypes().then(function (types) {
          if (!state.bondTarget || state.bondTarget.id !== peer.id) return;
          body.innerHTML = '';
          body.appendChild(el('div', 'bond-grid-title', '选择要绑定的关系，绑定后对方需通过申请'));
          var grid = el('div', 'bond-grid');
          (types || []).forEach(function (tp) {
            var b = el('button', 'bond-type-btn');
            b.type = 'button';
            b.style.color = tp.color || '#e0245e';
            b.style.borderColor = (tp.color || '#e0245e') + '55';
            b.style.background = 'linear-gradient(135deg, ' + (tp.color || '#e0245e') + '1a, ' + (tp.color || '#e0245e') + '08)';
            b.appendChild(el('div', 'bt-icon', tp.icon || '💞'));
            b.appendChild(el('div', 'bt-name', tp.name));
            b.onclick = function () { bondSendRequest(peer, tp.name); };
            grid.appendChild(b);
          });
          body.appendChild(grid);
        }).catch(function (e) { bondHandleErr(e, body); });
      })
      .catch(function (e) { bondHandleErr(e, body); });
  }

  function bondSendRequest(peer, typeName) {
    sb.rpc('bond_request', { p_user_id: peer.id, p_type: typeName })
      .then(function (r) {
        if (r.error) throw r.error;
        toast('已发送「' + typeName + '」绑定申请，等待对方通过 💞');
        refreshBonds(false);
        renderBondModalBody();
      })
      .catch(function (e) { bondHandleErr(e); });
  }

  function bondHandleErr(e, box) {
    var m = (e && (e.message || '')) || '';
    if (/PGRST202|could not find the function|schema cache/i.test(m)) {
      if (box) bondSqlMissing(box); else toast('需先在 Supabase 执行 20260919_close_bond.sql');
    } else if (/BOND_NOT_FRIEND/.test(m)) toast('只能和好友绑定关系');
    else if (/BOND_EXISTS/.test(m)) toast('你们已经绑定过关系了');
    else if (/BOND_PENDING_EXISTS/.test(m)) toast('已有一条待处理的绑定申请');
    else if (/BOND_BAD_TYPE/.test(m)) toast('关系类型不存在');
    else if (/BOND_BAD_TARGET/.test(m)) toast('目标用户不正确');
    else if (/BOND_REQ_NOT_FOUND/.test(m)) toast('申请不存在或已处理');
    else toast('操作失败：' + friendlyError(e));
  }

  // 关系卡（弹窗大卡 + 个人主页横幅共用）；withActions=true 时附「解除绑定」
  function renderBondBanner(box, b, withActions) {
    box.innerHTML = '';
    var color = b.color || '#e0245e';
    var card = el('div', 'bond-card');
    card.style.background = 'linear-gradient(135deg, ' + color + '2e, ' + color + '0f)';
    card.style.borderColor = color + '59';
    card.setAttribute('data-icon', b.icon || '💞');
    var icon = el('div', 'bond-card-icon', b.icon || '💞');
    icon.style.background = color + '26';
    icon.style.color = color;
    var main = el('div', 'bond-card-main');
    var tn = el('div', 'bond-card-type', b.bond_type);
    tn.style.color = color;
    main.appendChild(tn);
    main.appendChild(el('div', 'bond-card-int', '❤️ 亲密度 ' + (b.intimacy || 0)));
    if (b.bound_at) {
      try { main.appendChild(el('div', 'bond-card-since', '绑定于 ' + fmtDateTime(b.bound_at))); } catch (e) {}
    }
    card.appendChild(icon); card.appendChild(main);
    box.appendChild(card);

    if (withActions && state.bondTarget) {
      var ub = el('button', 'bond-btn bond-btn-no bond-unbind', '解除绑定');
      ub.type = 'button';
      var armed = false;
      ub.onclick = function () {
        if (!armed) { armed = true; ub.textContent = '再点一次确认解除'; setTimeout(function () { armed = false; ub.textContent = '解除绑定'; }, 3000); return; }
        sb.rpc('bond_unbind', { p_user_id: state.bondTarget.id })
          .then(function (r) {
            if (r.error) throw r.error;
            toast('已解除关系');
            refreshBonds(false);
            renderBondModalBody();
          })
          .catch(bondHandleErr);
      };
      box.appendChild(ub);
    }
  }

  /* ---------- GM 后台 / 管理后台：关系绑定 tab ---------- */
  function openGmBondsTab() {
    loadGmBondTypeSelect();
    gmBondList();
  }

  function loadGmBondTypeSelect() {
    return sb.rpc('bond_list_types').then(function (r) {
      if (r.error) throw r.error;
      state.bondTypes = r.data || [];
      var sel = $('gm-bond-type');
      if (sel) {
        sel.innerHTML = '';
        state.bondTypes.forEach(function (t) {
          var o = document.createElement('option');
          o.value = t.name;
          o.textContent = (t.icon || '') + ' ' + t.name;
          sel.appendChild(o);
        });
      }
      return state.bondTypes;
    }).catch(function () {});
  }

  // GM 输入（手机号 / 编号 / uid）→ 精确解析成用户行
  function gmResolveBondUser(q) {
    return sb.rpc('gm_search_users', { p_pwd: gmPwd, p_query: String(q || '').trim() })
      .then(function (r) {
        if (r.error) throw r.error;
        var rows = r.data || [];
        var s = String(q || '').trim().toLowerCase();
        var hit = null;
        rows.forEach(function (u) {
          if (hit) return;
          if (u.phone && String(u.phone).toLowerCase() === s) hit = u;
          else if (u.user_number != null && String(u.user_number) === s) hit = u;
          else if (u.id && String(u.id).toLowerCase() === s) hit = u;
        });
        if (!hit && rows.length === 1) hit = rows[0];
        return hit;
      });
  }

  function gmBondMsg(text, isErr) {
    var m = $('gm-bond-msg');
    if (m) { m.textContent = text || ''; m.classList.toggle('err', !!isErr); }
  }

  function gmBondResolve2() {
    var qa = $('gm-bond-user-a'), qb = $('gm-bond-user-b');
    var va = (qa && qa.value || '').trim(), vb = (qb && qb.value || '').trim();
    if (!va || !vb) { gmBondMsg('请填写两个用户（手机号 / 编号 / uid）', true); return Promise.resolve(null); }
    return Promise.all([gmResolveBondUser(va), gmResolveBondUser(vb)]).then(function (res) {
      if (!res[0]) { gmBondMsg('用户A 未精确匹配到：' + va, true); return null; }
      if (!res[1]) { gmBondMsg('用户B 未精确匹配到：' + vb, true); return null; }
      if (res[0].id === res[1].id) { gmBondMsg('不能和自己绑定', true); return null; }
      return res;
    });
  }

  function gmBondList() {
    var box = $('gm-bond-list');
    if (!box) return;
    box.innerHTML = '<div class="gm-empty">加载中…</div>';
    sb.rpc('gm_bond_list', { p_pwd: gmPwd })
      .then(function (r) {
        if (r.error) throw r.error;
        var rows = r.data || [];
        gmBondRows = rows;
        gmBondRenderList();
      })
      .catch(function (e) {
        var m = (e && (e.message || '')) || '';
        box.innerHTML = '';
        if (/PGRST202|could not find the function|schema cache/i.test(m)) {
          box.appendChild(el('div', 'gm-empty', '需先在 Supabase 执行 20260919_close_bond.sql'));
        } else if (/GM_FORBIDDEN/.test(m)) {
          box.appendChild(el('div', 'gm-empty', '口令已失效，请重新进入'));
        } else {
          box.appendChild(el('div', 'gm-empty', '加载失败：' + friendlyError(e)));
        }
      });
  }

  var gmBondRows = [];

  function gmBondRenderList() {
    var box = $('gm-bond-list');
    if (!box) return;
    var kw = (($('gm-bond-search') || {}).value || '').trim().toLowerCase();
    box.innerHTML = '';
    var rows = gmBondRows.filter(function (b) {
      if (!kw) return true;
      return [b.a_name, b.a_phone, b.b_name, b.b_phone, b.bond_type]
        .some(function (v) { return v && String(v).toLowerCase().indexOf(kw) >= 0; });
    });
    if (!rows.length) {
      box.appendChild(el('div', 'gm-empty', kw ? '未找到匹配的绑定' : '暂无绑定关系'));
      return;
    }
    rows.forEach(function (b) {
      var card = el('div', 'gm-bond-item');
      var icon = el('span', 'gm-bond-icon', b.icon || '💞');
      icon.style.background = (b.color || '#e0245e') + '22';
      var main = el('div', 'gm-bond-main');
      var ln = el('div', 'gm-bond-line');
      var tn = el('span', 'gm-bond-type', b.bond_type);
      tn.style.color = b.color || '#e0245e';
      ln.appendChild(tn);
      ln.appendChild(el('span', 'gm-bond-int', '❤️ ' + (b.intimacy || 0)));
      main.appendChild(ln);
      main.appendChild(el('div', 'gm-bond-pair',
        (b.a_name || '') + (b.a_phone ? '（' + b.a_phone + '）' : '') +
        ' × ' + (b.b_name || '') + (b.b_phone ? '（' + b.b_phone + '）' : '')));
      var meta = b.bound_by_name ? ('强制绑定 · ' + b.bound_by_name) : '';
      if (b.created_at) {
        try { meta = (meta ? meta + ' · ' : '') + fmtDateTime(b.created_at); } catch (e) {}
      }
      if (meta) main.appendChild(el('div', 'gm-bond-meta', meta));

      // v304：行内编辑器（手机 WebView 不支持 prompt/confirm，弃用弹窗，全部行内交互）
      var editBox = el('div', 'gm-bond-edit');
      editBox.hidden = true;
      var closeEditor = function () { editBox.hidden = true; editBox.innerHTML = ''; };
      function openEditor(kind) {
        editBox.innerHTML = '';
        editBox.hidden = false;
        if (kind === 'int') {
          var inp = document.createElement('input');
          inp.type = 'number'; inp.className = 'bond-gm-num';
          inp.min = '0'; inp.max = '9999999';
          inp.value = String(b.intimacy || 0);
          var ok = el('button', 'btn-mini bond-gm-go', '确定'); ok.type = 'button';
          var no = el('button', 'btn-mini', '取消'); no.type = 'button';
          ok.onclick = function () {
            var v = parseInt(inp.value, 10);
            if (isNaN(v) || v < 0) { toast('请输入不小于 0 的数字'); return; }
            ok.disabled = true;
            sb.rpc('gm_bond_set_intimacy', { p_pwd: gmPwd, p_user_a: b.a_id, p_user_b: b.b_id, p_value: v })
              .then(function (r) {
                if (r.error) throw r.error;
                toast('已设为 ' + v);
                closeEditor();
                gmBondList();
              })
              .catch(function (e2) { ok.disabled = false; toast('失败：' + friendlyError(e2)); });
          };
          no.onclick = closeEditor;
          editBox.appendChild(inp); editBox.appendChild(ok); editBox.appendChild(no);
          try { inp.focus(); } catch (e) {}
        } else {
          // 改类型：复用 gm_bond_force 的 upsert（只换类型，亲密度保留），无需额外 SQL
          var types = state.bondTypes || [];
          if (!types.length) {
            editBox.appendChild(el('span', 'gm-bond-edit-tip', '类型列表加载中，请稍后再点'));
            return;
          }
          var sel = document.createElement('select');
          sel.className = 'bond-gm-select';
          types.forEach(function (t) {
            var o = document.createElement('option');
            o.value = t.name;
            o.textContent = (t.icon || '') + ' ' + t.name;
            if (t.name === b.bond_type) o.selected = true;
            sel.appendChild(o);
          });
          var ok2 = el('button', 'btn-mini bond-gm-go', '保存'); ok2.type = 'button';
          var no2 = el('button', 'btn-mini', '取消'); no2.type = 'button';
          ok2.onclick = function () {
            ok2.disabled = true;
            sb.rpc('gm_bond_force', { p_pwd: gmPwd, p_user_a: b.a_id, p_user_b: b.b_id, p_type: sel.value })
              .then(function (r) {
                if (r.error) throw r.error;
                toast('关系已改为「' + sel.value + '」（亲密度保留）');
                closeEditor();
                gmBondList();
              })
              .catch(function (e2) { ok2.disabled = false; toast('失败：' + friendlyError(e2)); });
          };
          no2.onclick = closeEditor;
          editBox.appendChild(sel); editBox.appendChild(ok2); editBox.appendChild(no2);
        }
      }

      var ops = el('div', 'gm-bond-ops');
      var bType = el('button', 'btn-mini', '改类型'); bType.type = 'button';
      bType.onclick = function () {
        if (!editBox.hidden && editBox.firstChild && editBox.firstChild.tagName === 'SELECT') { closeEditor(); return; }
        openEditor('type');
      };
      var bInt = el('button', 'btn-mini', '改亲密度'); bInt.type = 'button';
      bInt.onclick = function () {
        if (!editBox.hidden && editBox.firstChild && editBox.firstChild.tagName === 'INPUT') { closeEditor(); return; }
        openEditor('int');
      };
      // 解除：两步点击确认（WebView 无 confirm 弹窗）
      var bDel = el('button', 'btn-mini gm-bond-un', '解除'); bDel.type = 'button';
      var armed = false, armTimer = null;
      bDel.onclick = function () {
        if (!armed) {
          armed = true;
          bDel.textContent = '确认解除?';
          bDel.classList.add('danger-arm');
          armTimer = setTimeout(function () {
            armed = false;
            bDel.textContent = '解除';
            bDel.classList.remove('danger-arm');
          }, 3000);
          return;
        }
        clearTimeout(armTimer);
        bDel.disabled = true; bDel.textContent = '解除中…';
        sb.rpc('gm_bond_remove', { p_pwd: gmPwd, p_user_a: b.a_id, p_user_b: b.b_id })
          .then(function (r) {
            if (r.error) throw r.error;
            toast('已解除并清理待处理申请');
            gmBondList();
          })
          .catch(function (e2) {
            bDel.disabled = false; bDel.textContent = '解除'; bDel.classList.remove('danger-arm'); armed = false;
            toast('失败：' + friendlyError(e2));
          });
      };
      ops.appendChild(bType); ops.appendChild(bInt); ops.appendChild(bDel);
      card.appendChild(icon); card.appendChild(main); card.appendChild(ops);
      card.appendChild(editBox);
      box.appendChild(card);
    });
  }

  // v300：按 uid 打开个人主页（群聊内点成员昵称 / 群成员列表行进来；本地资料缺失时先拉一次）
  function openProfileById(uid, fallbackName) {
    if (!uid || uid === state.uid) return;
    var p = state.profilesById[uid] || {};
    var peer = {
      id: uid,
      nickname: p.nickname || fallbackName || '',
      phone: p.phone || '',
      avatar: p.avatar_path || '',
      hide_phone: !!p.hide_phone,
      user_number: (p.user_number != null) ? p.user_number : null
    };
    openProfile(peer);
    if (!p.nickname) {
      sb.from('profiles').select('id,nickname,phone,avatar_path,hide_phone,user_number').eq('id', uid).maybeSingle()
        .then(function (r) {
          if (r.error || !r.data) return;
          var d = r.data;
          state.profilesById[uid] = {
            nickname: d.nickname, avatar_path: d.avatar_path, phone: d.phone,
            user_number: d.user_number, hide_phone: d.hide_phone
          };
          peer.nickname = d.nickname || peer.nickname;
          peer.phone = d.phone || '';
          peer.avatar = d.avatar_path || '';
          peer.hide_phone = !!d.hide_phone;
          peer.user_number = d.user_number;
          openProfile(peer);   // 资料补齐后再刷一次头部
        })
        .catch(function () {});
    }
  }

  /* ============================================================
   *  v301：在线聊天室
   *  与所有「在线且处于聊天室内」的用户群聊；点头像 → 个人主页（看称号 / 加好友）
   * ============================================================ */
  function openChatRoom() {
    if (!state.uid) return;
    state.chatRoomOpen = true;
    var inp = $('cr-input'); if (inp) inp.value = '';
    showModal('chatroom-modal');
    renderChatRoomMessages();
    refreshChatRoomOnline();
    chatRoomHeartbeat();
    if (state.crHeartTimer) clearInterval(state.crHeartTimer);
    state.crHeartTimer = setInterval(chatRoomHeartbeat, 15000);
    if (state.crOnlineTimer) clearInterval(state.crOnlineTimer);
    state.crOnlineTimer = setInterval(refreshChatRoomOnline, 15000);   // v310：性能优化，聊天室在线轮询 10s→15s（与心跳对齐）
    subscribeChatRoom();
    try { inp && inp.focus(); } catch (e) {}
  }

  // 退出聊天室：只清除「在场状态」（不再计入在线人数），**绝不删除任何聊天记录**。
  // 消息本体在 chatroom_messages 表里永久保留，下次进入仍会拉出最近 60 条；
  // #cr-body 里的已渲染消息也保留，重进时不会闪空。
  function closeChatRoom() {
    state.chatRoomOpen = false;
    hideModal('chatroom-modal');
    if (state.crHeartTimer) { clearInterval(state.crHeartTimer); state.crHeartTimer = null; }
    if (state.crOnlineTimer) { clearInterval(state.crOnlineTimer); state.crOnlineTimer = null; }
    unsubscribeChatRoom();
    try {
      sb.rpc('chatroom_leave').catch(function () {});   // 仅删 presence，不动消息
    } catch (e) {}
  }

  function chatRoomHeartbeat() {
    if (!state.chatRoomOpen) return;
    try { sb.rpc('chatroom_heartbeat'); } catch (e) {}
  }

  function crScrollBottom() {
    var box = $('cr-body');
    if (box) box.scrollTop = box.scrollHeight;
  }

  function crMessageNode(m) {
    var isMe = m.user_id === state.uid;
    var row = el('div', 'cr-msg' + (isMe ? ' me' : ''));
    row.setAttribute('data-id', m.id);
    var av = el('div', 'avatar sm cr-av');
    setAvatar(av, { nickname: m.nickname, phone: '', avatarPath: m.avatar_path });
    applyTitleFrame(av, m.user_id);
    av.onclick = function () { openProfileById(m.user_id, m.nickname); };
    var main = el('div', 'cr-main');
    var head = el('div', 'cr-msg-head');
    var nm = el('span', 'cr-name', m.nickname || (m.user_number != null ? ('用户 #' + m.user_number) : '用户'));
    addTitleBadge(nm, m.user_id);
    head.appendChild(nm);
    head.appendChild(el('span', 'cr-time', fmtTime(m.created_at)));
    main.appendChild(head);
    main.appendChild(el('div', 'cr-bubble', m.content || ''));
    row.appendChild(av); row.appendChild(main);
    return row;
  }

  function renderChatRoomMessages() {
    var box = $('cr-body');
    if (!box) return;
    // v305：不清空已有消息——退出/重进时先看到上一次的内容，拉到新数据再整体替换，
    // 既避免闪烁，也让「聊天记录一直保留」在体验上可见（消息本体存在 chatroom_messages，永不删除）
    var hadMsg = !!box.querySelector('.cr-msg');
    var oldTip = box.querySelector('.cr-tip');
    if (oldTip) domRemove(oldTip);
    var tip = el('div', 'cr-tip', '加载中…');
    if (!hadMsg) box.appendChild(tip);
    sb.rpc('chatroom_list', { p_limit: 60 })
      .then(function (r) {
        if (r.error) throw r.error;
        var rows = (r.data || []).slice().reverse();
        box.innerHTML = '';
        if (!rows.length) {
          box.appendChild(el('div', 'cr-tip', '还没有人发言，来打个招呼吧'));
          return;
        }
        rows.forEach(function (m) { box.appendChild(crMessageNode(m)); });
        crScrollBottom();
      })
      .catch(function (e) {
        var msg = (e && (e.message || '')) || '';
        domRemove(tip);
        if (hadMsg) { toast('刷新聊天室消息失败：' + friendlyError(e)); return; }  // 保留历史
        box.innerHTML = '';
        if (/PGRST202|could not find the function|schema cache/i.test(msg)) {
          box.appendChild(el('div', 'cr-tip', '需先在 Supabase 执行 20260919_chat_room.sql'));
        } else {
          box.appendChild(el('div', 'cr-tip', '加载失败：' + friendlyError(e)));
        }
      });
  }

  function crAppendMessage(m) {
    var box = $('cr-body');
    if (!box || !m || !m.id) return;
    if (box.querySelector('[data-id="' + m.id + '"]')) return;
    var tip = box.querySelector('.cr-tip');
    if (tip) domRemove(tip);
    var p = state.profilesById[m.user_id] || {};
    var mk = function (nick, ava, uno) {
      return crMessageNode({
        id: m.id, user_id: m.user_id, content: m.content, created_at: m.created_at,
        nickname: nick, avatar_path: ava, user_number: uno
      });
    };
    box.appendChild(mk(p.nickname, p.avatar_path, p.user_number));
    crScrollBottom();
    if (!p.nickname && m.user_id !== state.uid) {
      sb.from('profiles').select('id,nickname,avatar_path,user_number').eq('id', m.user_id).maybeSingle()
        .then(function (r) {
          if (r.error || !r.data) return;
          var d = r.data;
          state.profilesById[m.user_id] = { nickname: d.nickname, avatar_path: d.avatar_path, user_number: d.user_number };
          var old = box.querySelector('[data-id="' + m.id + '"]');
          if (old) domReplace(old, mk(d.nickname, d.avatar_path, d.user_number));
        })
        .catch(function () {});
    }
  }

  function refreshChatRoomOnline() {
    var cnt = $('cr-online-count');
    if (!state.uid) return;
    sb.rpc('chatroom_online')
      .then(function (r) {
        if (r.error) throw r.error;
        var rows = r.data || [];
        if (cnt) cnt.textContent = '在线 ' + rows.length + ' 人';
        var box = $('cr-members');
        if (!box) return;
        box.innerHTML = '';
        rows.forEach(function (u) {
          var av = el('div', 'avatar sm cr-member-av');
          addOnlineDot(av, u.user_id);
          setAvatar(av, { nickname: u.nickname, phone: '', avatarPath: u.avatar_path });
          applyTitleFrame(av, u.user_id);
          av.title = u.nickname || '用户';
          av.onclick = function () { openProfileById(u.user_id, u.nickname); };
          box.appendChild(av);
        });
      })
      .catch(function () { if (cnt) cnt.textContent = '在线 —'; });
  }

  function sendChatRoomMessage() {
    var inp = $('cr-input');
    if (!inp) return;
    var txt = (inp.value || '').trim();
    if (!txt) return;
    inp.value = '';
    sb.rpc('chatroom_send', { p_content: txt })
      .then(function (r) {
        if (r.error) throw r.error;
        // Realtime 未开启时兜底：1.2s 后若自己的消息还没出现就整表重拉
        var id = r.data;
        setTimeout(function () {
          var box = $('cr-body');
          if (id && box && !box.querySelector('[data-id="' + id + '"]')) renderChatRoomMessages();
        }, 1200);
        refreshChatRoomOnline();
      })
      .catch(function (e) {
        var msg = (e && (e.message || '')) || '';
        if (/PGRST202|could not find the function|schema cache/i.test(msg)) toast('需先在 Supabase 执行 20260919_chat_room.sql');
        else if (/CHATROOM_TOO_LONG/.test(msg)) toast('消息过长（最多 500 字）');
        else toast('发送失败：' + friendlyError(e));
      });
  }

  function subscribeChatRoom() {
    if (state.crChannel || !sb.channel) return;
    try {
      state.crChannel = sb.channel('chatroom-public')
        .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'chatroom_messages' }, function (payload) {
          if (!state.chatRoomOpen) return;
          crAppendMessage(payload.new);
        })
        .subscribe();
    } catch (e) { state.crChannel = null; }
  }
  function unsubscribeChatRoom() {
    if (state.crChannel) {
      try { sb.removeChannel(state.crChannel); } catch (e) {}
      state.crChannel = null;
    }
  }

  /* ---------- v299 / v300 / v301 事件绑定（面板 HTML 均在脚本标签之前，可直接绑定） ---------- */
  (function bondBindOnce() {
    var bc = $('bond-close');
    if (bc) bc.addEventListener('click', closeBondModal);
    var gf = $('gm-bond-force-btn');
    if (gf) gf.addEventListener('click', function () {
      gmBondResolve2().then(function (res) {
        if (!res) return;
        var tn = ($('gm-bond-type') || {}).value;
        sb.rpc('gm_bond_force', { p_pwd: gmPwd, p_user_a: res[0].id, p_user_b: res[1].id, p_type: tn })
          .then(function (r) {
            if (r.error) throw r.error;
            gmBondMsg('已强制绑定 ' + (res[0].nickname || '') + ' × ' + (res[1].nickname || '') + '（' + tn + '）');
            gmBondList();
          })
          .catch(function (e) { gmBondMsg('失败：' + friendlyError(e), true); });
      });
    });
    var gr = $('gm-bond-remove-btn');
    if (gr) gr.addEventListener('click', function () {
      gmBondResolve2().then(function (res) {
        if (!res) return;
        sb.rpc('gm_bond_remove', { p_pwd: gmPwd, p_user_a: res[0].id, p_user_b: res[1].id })
          .then(function (r) { if (r.error) throw r.error; gmBondMsg('已解除并清理待处理申请'); gmBondList(); })
          .catch(function (e) { gmBondMsg('失败：' + friendlyError(e), true); });
      });
    });
    var gi = $('gm-bond-set-int-btn');
    if (gi) gi.addEventListener('click', function () {
      var v = parseInt(($('gm-bond-intimacy') || {}).value, 10);
      if (isNaN(v) || v < 0) { gmBondMsg('请输入不小于 0 的亲密度', true); return; }
      gmBondResolve2().then(function (res) {
        if (!res) return;
        sb.rpc('gm_bond_set_intimacy', { p_pwd: gmPwd, p_user_a: res[0].id, p_user_b: res[1].id, p_value: v })
          .then(function (r) { if (r.error) throw r.error; gmBondMsg('亲密度已设为 ' + v); gmBondList(); })
          .catch(function (e) { gmBondMsg('失败：' + friendlyError(e), true); });
      });
    });
    var ga = $('gm-bond-addtype-btn');
    if (ga) ga.addEventListener('click', function () {
      var n = (($('gm-bond-new-name') || {}).value || '').trim();
      var ic = (($('gm-bond-new-icon') || {}).value || '').trim();
      var cc = (($('gm-bond-new-color') || {}).value || '').trim();
      if (!n) { gmBondMsg('请输入类型名称', true); return; }
      sb.rpc('gm_bond_add_type', { p_pwd: gmPwd, p_name: n, p_icon: ic, p_color: cc })
        .then(function (r) {
          if (r.error) throw r.error;
          gmBondMsg('已添加/更新类型「' + n + '」');
          var nn = $('gm-bond-new-name'); if (nn) nn.value = '';
          var ii = $('gm-bond-new-icon'); if (ii) ii.value = '';
          loadGmBondTypeSelect(); gmBondList();
        })
        .catch(function (e) { gmBondMsg('失败：' + friendlyError(e), true); });
    });
    var gd = $('gm-bond-deltype-btn');
    if (gd) gd.addEventListener('click', function () {
      var tn = ($('gm-bond-type') || {}).value;
      if (!tn) { gmBondMsg('请先选择类型', true); return; }
      sb.rpc('gm_bond_del_type', { p_pwd: gmPwd, p_name: tn })
        .then(function (r) {
          if (r.error) throw r.error;
          gmBondMsg('已删除类型「' + tn + '」');
          loadGmBondTypeSelect();
        })
        .catch(function (e) { gmBondMsg('失败：' + friendlyError(e), true); });
    });
    var gs = $('gm-bond-search');
    if (gs) gs.addEventListener('input', gmBondRenderList);
    var grf = $('gm-bond-refresh');
    if (grf) grf.addEventListener('click', gmBondList);

    // v300：群聊内点击成员昵称 → 个人主页（可在主页加好友，不区分群主/管理员）
    var msgBox = $('messages');
    if (msgBox) msgBox.addEventListener('click', function (e) {
      var t = e.target;
      if (!t || !t.classList || !t.classList.contains('msg-sender')) return;
      var node = t.parentNode, uid = null;
      while (node && node !== msgBox) {
        if (node.getAttribute && node.getAttribute('data-sender')) { uid = node.getAttribute('data-sender'); break; }
        node = node.parentNode;
      }
      if (!uid || uid === state.uid) return;
      openProfileById(uid, t.textContent);
    });

  })();

  /* ---------- v305：在线聊天室绑定
   * ⚠ 必须独立于 bondBindOnce：#chatroom-modal 的 HTML 在 <script> 标签之后
   * （index.html 约 1168 行，脚本在约 1134 行），脚本执行时节点还不存在，
   * 直接绑定会被 if (x) 静默跳过 → 表单原生提交导致页面重载（表现为「发送后自动退出」），
   * 且 ✕ 关闭按钮失效。故用 DOMContentLoaded 兜底。
   * ------------------------------------------------------------------------ */
  function initChatRoomBindings() {
    var creBtn = $('chatroom-entry-btn');
    if (creBtn) creBtn.addEventListener('click', openChatRoom);
    var crClose = $('cr-close');
    if (crClose) crClose.addEventListener('click', closeChatRoom);
    var crModal = $('chatroom-modal');
    if (crModal) crModal.addEventListener('click', function (e) {
      if (e.target === crModal) closeChatRoom();   // 点遮罩关闭（桌面端）
    });
    var crForm = $('cr-composer');
    if (crForm) crForm.addEventListener('submit', function (e) {
      e.preventDefault();                          // 关键：阻止原生提交导致页面重载
      sendChatRoomMessage();
    });
    var crSend = $('cr-send');
    if (crSend) {
      crSend.type = 'button';                      // 双保险：即便 submit 兜不到也不会提交表单
      crSend.addEventListener('click', function (e) { e.preventDefault(); sendChatRoomMessage(); });
    }
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initChatRoomBindings);
  } else {
    initChatRoomBindings();
  }

  function scrollBottom() {
    var box = $('messages');
    box.scrollTop = box.scrollHeight;
  }

  /* ============================================================
   *  举报（昵称 / 信息 / 视频 / 图片）
   * ============================================================ */
  var REPORT_TYPES = ['nickname', 'message', 'video', 'image'];
  var REPORT_LABEL = { nickname: '昵称', message: '信息', video: '视频', image: '图片' };

  function openReportModal() {
    if (!state.active) return;
    state.reportType = null;
    state.reportTargets = [];
    state.reportUserId = null;
    state.reportUserName = '';
    var chips = document.querySelectorAll('#report-types .report-chip');
    for (var i = 0; i < chips.length; i++) chips[i].classList.remove('active');
    $('report-targets').innerHTML = '<div class="gm-empty">请先选择举报类型</div>';
    $('report-detail').value = '';
    $('report-error').hidden = true;
    // 群聊：显示“按成员筛选”，可单独举报某成员并只显示其消息
    var mf = $('report-member-filter');
    if (state.active.type === 'group') {
      mf.hidden = false;
      $('report-member-search').value = '';
      $('report-member-list').innerHTML = '';
      $('report-member-sel').hidden = true;
      $('report-member-sel-name').textContent = '';
      loadGroupMemberProfiles(state.active.id).then(function () { renderReportMemberSearch(); });
    } else {
      mf.hidden = true;
    }
    showModal('report-modal');
  }

  function reportHasMid(mid) {
    for (var i = 0; i < state.reportTargets.length; i++) {
      if (state.reportTargets[i].msgId === mid) return true;
    }
    return false;
  }
  function reportRemoveMid(mid) {
    var arr = [];
    for (var i = 0; i < state.reportTargets.length; i++) {
      if (state.reportTargets[i].msgId !== mid) arr.push(state.reportTargets[i]);
    }
    state.reportTargets = arr;
  }
  function updateReportTip() {
    var tip = $('report-target-tip');
    if (!tip) return;
    var n = state.reportTargets.length;
    var scope = state.reportUserId ? ('（仅「' + state.reportUserName + '」）') : '';
    if (state.reportType === 'nickname') {
      tip.textContent = '点击「举报」即可提交该昵称/群名举报';
    } else if (n > 0) {
      tip.textContent = '已选择 ' + n + ' 条' + (REPORT_LABEL[state.reportType] || '') + scope + '，可继续勾选多条，点击「举报」一并提交';
    } else {
      tip.textContent = '选择举报类型后，点击下方对应的聊天记录（可多选）' + scope + '：';
    }
  }

  // 根据当前选中的举报类型，列出可举报的聊天记录（信息/视频/图片，支持多选），
  // 或对于昵称直接以对方昵称作为唯一目标（单选）。
  function renderReportTargets() {
    var box = $('report-targets');
    var type = state.reportType;
    box.innerHTML = '';
    state.reportTargets = [];

    if (type === 'nickname') {
      var name;
      if (state.reportUserId) {
        name = state.reportUserName || (state.profilesById[state.reportUserId] && state.profilesById[state.reportUserId].nickname) || '用户';
      } else {
        name = displayName(state.active);
      }
      var item = el('button', 'report-item sel', '「' + (name || '?') + '」的昵称/群名');
      item.type = 'button';
      state.reportTargets = [{ ref: name || '', meta: '', msgId: null, filePath: null }];
      box.appendChild(item);
      updateReportTip();
      return;
    }

    var msgs = (state.activeMessages || []).filter(function (m) {
      if (m.deleted_by && m.deleted_by.indexOf(state.uid) >= 0) return false;
      if (m.sender_id === state.uid) return false; // 不能举报自己发的消息
      if (state.reportUserId && m.sender_id !== state.reportUserId) return false; // 群聊按成员筛选
      if (type === 'message') return m.kind === 'text';
      if (type === 'image')  return m.kind === 'image';
      if (type === 'video')  return m.kind === 'video' || isVideoFile(m);
      return false;
    });
    if (!msgs.length) {
      var emptyTip = state.reportUserId ? ('「' + state.reportUserName + '」') : '当前';
      box.innerHTML = '<div class="gm-empty">' + emptyTip + '聊天中没有可举报的' + (REPORT_LABEL[type] || '') + '</div>';
      updateReportTip();
      return;
    }
    msgs.slice().reverse().forEach(function (m) {
      var isMedia = type === 'image' || type === 'video';
      var preview = m.kind === 'text' ? (m.content || '(空消息)')
                  : (type === 'image' ? '[图片]' : '[视频]') + (m.file_name ? ' ' + m.file_name : '');
      var senderName = state.active.type === 'group'
        ? ((state.profilesById[m.sender_id] && state.profilesById[m.sender_id].nickname) || '成员')
        : (m.sender_id === state.uid ? '我' : '对方');
      var meta = (m.created_at ? fmtTime(m.created_at) : '') + ' · ' + senderName;
      var item = el('button', 'report-item');
      item.type = 'button';

      var info = el('div', 'rt-info');
      info.appendChild(el('div', 'rt-name', preview));
      info.appendChild(el('span', 'rt-meta', meta));

      if (isMedia && m.file_path) {
        var previewWrap = el('div', 'rt-preview');
        var thumb = document.createElement(type === 'video' ? 'video' : 'img');
        if (type === 'video') { thumb.preload = 'metadata'; thumb.playsInline = true; }
        previewWrap.appendChild(thumb);
        previewWrap.onclick = function (e) {
          e.stopPropagation();
          signedUrl(m.file_path).then(function (u) {
            if (!u) { toast('预览地址获取失败'); return; }
            openReportPreview(u, type === 'video');
          });
        };
        item.appendChild(previewWrap);
        signedUrl(m.file_path).then(function (u) { if (u) thumb.src = u; });
      }
      item.appendChild(info);

      if (reportHasMid(m.id)) item.classList.add('sel');
      item.onclick = function () {
        if (reportHasMid(m.id)) {
          reportRemoveMid(m.id);
          item.classList.remove('sel');
        } else {
          state.reportTargets.push({ ref: preview, meta: meta, msgId: m.id, filePath: m.file_path });
          item.classList.add('sel');
        }
        updateReportTip();
      };
      box.appendChild(item);
    });
    updateReportTip();
  }

  // 群聊举报：按成员搜索并选中单一用户，选中后仅显示其发送的消息
  function renderReportMemberSearch() {
    var box = $('report-member-list');
    if (!box) return;
    box.innerHTML = '';
    if (!state.active || state.active.type !== 'group') return;
    var q = ($('report-member-search').value || '').trim().toLowerCase();
    var list = (state.active.memberIds || []).map(function (uid) {
      return { id: uid, p: state.profilesById[uid] || { nickname: '用户', phone: '' } };
    }).filter(function (it) {
      if (it.id === state.uid) return false; // 不能举报自己
      if (!q) return true;
      var n = (it.p.nickname || '').toLowerCase();
      var ph = (it.p.phone || '').toLowerCase();
      return n.indexOf(q) >= 0 || ph.indexOf(q) >= 0;
    });
    if (!list.length) {
      box.appendChild(el('div', 'gm-empty', q ? '未找到匹配成员' : '群暂无成员'));
      return;
    }
    list.forEach(function (it) {
      var item = el('button', 'report-member-item');
      item.type = 'button';
      item.appendChild(el('div', 'rm-name', it.p.nickname || '用户'));
      if (it.p.phone) item.appendChild(el('div', 'rm-ph', it.p.phone));
      item.onclick = function () { selectReportMember(it.id, it.p.nickname || '用户'); };
      box.appendChild(item);
    });
  }

  function selectReportMember(uid, name) {
    state.reportUserId = uid;
    state.reportUserName = name;
    $('report-member-search').value = '';
    $('report-member-list').innerHTML = '';
    $('report-member-sel').hidden = false;
    $('report-member-sel-name').textContent = name;
    state.reportTargets = [];
    renderReportTargets();
  }

  function clearReportMember() {
    state.reportUserId = null;
    state.reportUserName = '';
    $('report-member-sel').hidden = true;
    $('report-member-sel-name').textContent = '';
    $('report-member-search').value = '';
    renderReportMemberSearch();
    state.reportTargets = [];
    renderReportTargets();
  }

  function submitReport() {
    var err = $('report-error');
    if (!state.active) { err.hidden = false; err.textContent = '未进入任何聊天'; return; }
    if (REPORT_TYPES.indexOf(state.reportType) < 0) {
      err.hidden = false; err.textContent = '请选择举报类型'; return;
    }
    if (!state.reportTargets || state.reportTargets.length === 0) {
      err.hidden = false; err.textContent = '请选择要举报的' + (REPORT_LABEL[state.reportType] || '对象'); return;
    }
    // 兜底：禁止举报自己（群聊选中自己、或昵称类型选中自己时拦截）
    if (state.reportUserId && state.reportUserId === state.uid) {
      err.hidden = false; err.textContent = '不能举报自己'; return;
    }
    var isGroup = state.active.type === 'group';
    var reportedId = state.reportUserId || state.active.id;
    var reportedKind = state.reportUserId ? 'user' : (isGroup ? 'group' : 'user');
    var detail = ($('report-detail').value || '').trim();
    var total = state.reportTargets.length;
    var ok = 0, fail = 0, lastErr = '';

    function resetReportModal() {
      state.reportTargets = [];
      var chips = document.querySelectorAll('#report-types .report-chip');
      for (var i = 0; i < chips.length; i++) chips[i].classList.remove('selected');
      var box = $('report-targets');
      if (box) box.innerHTML = '<div class="gm-empty">选择举报类型后，点击下方对应的聊天记录（可多选）</div>';
      var tip = $('report-tip');
      if (tip) tip.textContent = '选择举报类型后，点击下方对应的聊天记录（可多选）：';
      var di = $('report-detail');
      if (di) di.value = '';
    }

    function finishReport() {
      hideModal('report-modal');
      resetReportModal();
      if (fail === 0) {
        toast('举报已提交（' + ok + ' 项），开发者和管理员将会处理');
      } else {
        toast('举报提交完成：成功 ' + ok + ' 项，失败 ' + fail + ' 项' + (lastErr ? '（' + lastErr + '）' : ''));
      }
    }

    // 逐条串行提交：规避 Supabase thenable 不能 Promise.all 的问题
    function doOne(idx) {
      if (idx >= total) { finishReport(); return; }
      var t = state.reportTargets[idx];
      var payload = {
        p_reported_id: reportedId,
        p_reported_kind: reportedKind,
        p_report_type: state.reportType,
        p_target_ref: t.ref + (t.meta ? '  (' + t.meta + ')' : ''),
        p_file_path: t.filePath || null,
        p_detail: detail
      };
      Promise.resolve(sb.rpc('submit_user_report', payload))
        .then(function (r) {
          if (r.error) throw r.error;
          ok++;
          doOne(idx + 1);
        })
        .catch(function (e) {
          fail++;
          var msg = (e && (e.message || '')) || '';
          if (/CANNOT_REPORT_SELF/.test(msg)) { lastErr = '不能举报自己'; }
          else { lastErr = friendlyError(e); }
          doOne(idx + 1);
        });
    }
    doOne(0);
  }

  function appendMessage(m) {
    var box = $('messages');
    // 幂等：同一消息只渲染一次，避免实时推送与兜底轮询重复追加
    if (m && m.id && box.querySelector('[data-id="' + m.id + '"]')) return;
    // 同步进当前会话缓存（供举报选择器使用），去重
    if (m && m.id && state.activeMessages) {
      var dup = false;
      for (var i = 0; i < state.activeMessages.length; i++) {
        if (state.activeMessages[i] && state.activeMessages[i].id === m.id) { dup = true; break; }
      }
      if (!dup) state.activeMessages.push(m);
      if (m.sender_id) state.activeSenderIds[m.sender_id] = 1;
      // v308：记录当前会话「已显示到哪条消息为止」（用服务端 created_at，不用本地时钟，
      // 避免手机时间不准导致误判）。离开会话时据此识别迟到的实时事件。
      if (m.created_at && state.active && state.active.id) {
        if (!state.seenTsByPeer) state.seenTsByPeer = {};
        var _ct = new Date(m.created_at).getTime() || 0;
        if (_ct > (state.seenTsByPeer[state.active.id] || 0)) state.seenTsByPeer[state.active.id] = _ct;
      }
    }
    // 必须先渲染再动 DOM：本端已删除的消息返回 null，
    // 若先把空态提示删掉再 return，聊天区会变成彻底空白（一键清空后最易触发）
    var node = renderMessage(m);
    if (!node) return;
    var near = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
    // 移除「还没有消息」空态：它未必是第一个 .day-sep，需遍历全部
    var seps = box.querySelectorAll('.day-sep');
    for (var i = seps.length - 1; i >= 0; i--) {
      if (seps[i].textContent === EMPTY_TIP) domRemove(seps[i]);
    }
    // 清空后追加的第一条消息缺少日期分隔，这里按需补上
    if (m && m.created_at && !box.querySelector('.msg')) {
      box.appendChild(el('div', 'day-sep', dayLabel(m.created_at)));
    }
    box.appendChild(node);
    if (near) scrollBottom();
  }

  // 视频/音频类扩展名，命中后即使消息被存成 file 类型也内联播放，绝不开新网页
  var VIDEO_EXT = ['mp4', 'webm', 'mov', 'm4v', 'ogv', '3gp', 'mkv', 'avi'];

  function isVideoFile(m) {
    if (m.kind === 'video') return true;
    var ext = (m.file_name || '').split('.').pop().toLowerCase().replace(/[^a-z0-9]/g, '');
    return VIDEO_EXT.indexOf(ext) >= 0;
  }

  // 统一的内联视频气泡：气泡内直接 <video> 播放；点空白处进 lightbox 全屏播；全程不跳新网页
  function buildVideoBubble(m) {
    var bubble = el('div', 'bubble media');
    var vid = document.createElement('video');
    vid.controls = true;
    vid.preload = 'metadata';
    vid.playsInline = true;
    bubble.appendChild(vid);
    signedUrl(m.file_path).then(function (u) {
      if (!u) return;
      vid.src = u;
      // 点视频控件本身只控制播放，不触发全屏 lightbox
      vid.onclick = function (e) { e.stopPropagation(); };
    });
    // 点气泡空白处 → 全屏内联播放（不开新网页）
    bubble.onclick = function () {
      signedUrl(m.file_path).then(function (u) {
        if (!u) return;
        var lb = $('lightbox');
        var im = $('lightbox-img'), vv = $('lightbox-video');
        im.hidden = true; vv.hidden = false; vv.src = u;
        lb.classList.add('open');
        vv.play().catch(function () {});
      });
    };
    return bubble;
  }

  // 把消息文本中的 URL 渲染为可点击链接；手动构建节点，杜绝 innerHTML 注入。
  function renderTextWithLinks(text) {
    var frag = document.createDocumentFragment();
    if (!text) return frag;
    // 匹配 http(s):// 与 www. 开头的链接；排除常见结尾标点，避免把句末标点吞进链接
    var re = /(https?:\/\/[^\s<>"'）)]+|www\.[^\s<>"'）)]+)/gi;
    var last = 0, mt;
    while ((mt = re.exec(text)) !== null) {
      if (mt.index > last) frag.appendChild(document.createTextNode(text.slice(last, mt.index)));
      var raw = mt[0];
      var href = /^https?:\/\//i.test(raw) ? raw : ('https://' + raw);
      var a = document.createElement('a');
      a.className = 'chat-link';
      a.href = href;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = raw;
      // 阻止冒泡，避免误触发消息级操作（如长按菜单）
      a.addEventListener('click', function (e) { e.stopPropagation(); });
      frag.appendChild(a);
      last = re.lastIndex;
    }
    if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
    return frag;
  }

  function renderMessage(m) {
    var out = m.sender_id === state.uid;
    var wrap = el('div', 'msg ' + (out ? 'out' : 'in'));
    wrap.dataset.id = m.id;
    if (out && m.created_at) wrap.dataset.ts = new Date(m.created_at).getTime();

    // 本端已删除（含一键清空）：仅自己可见，直接不渲染（对方无感）
    if (m.deleted_by && m.deleted_by.indexOf(state.uid) >= 0) return null;

    if (m.recalled) {
      wrap.className = 'msg recalled';
      wrap.appendChild(el('div', 'recalled-note',
        out ? '你撤回了一条消息' : '对方撤回了一条消息'));
      // 本人撤回后 1 分钟内：提供「重新编辑」，点击把原文填回输入框
      if (out && state.recalledEdit) {
        var _re = state.recalledEdit[m.id];
        if (_re && (Date.now() - _re.ts) < 60 * 1000 && _re.content) {
          var _reb = el('button', 're-edit-btn', '重新编辑');
          _reb.type = 'button';
          _reb.onclick = function () {
            var _box = $('msg-input');
            if (_box) {
              _box.value = _re.content;
              if (window.fitTextarea) fitTextarea(_box);
              try { _box.focus(); } catch (e2) {}
            }
            delete state.recalledEdit[m.id];
            if (_reb.parentNode) domRemove(_reb);
          };
          wrap.appendChild(_reb);
        }
      }
      return wrap;
    }

    var bubble;
    if (m.kind === 'text') {
      bubble = el('div', 'bubble');
      bubble.appendChild(renderTextWithLinks(m.content || ''));
    } else if (m.kind === 'image') {
      bubble = el('div', 'bubble media');
      var img = document.createElement('img');
      img.alt = m.file_name || '图片';
      img.loading = 'lazy';
      bubble.appendChild(img);
      signedUrl(m.file_path).then(function (u) {
        if (!u) return;
        img.src = u;
        img.onclick = function () {
          var lb = $('lightbox');
          var im = $('lightbox-img'), vv = $('lightbox-video');
          vv.hidden = true; im.hidden = false; im.src = u;
          lb.classList.add('open');
        };
      });
    } else if (m.kind === 'video') {
      bubble = buildVideoBubble(m);
    } else {
      // 视频文件即使被存成 file 类型，也内联播放，不开新网页
      if (isVideoFile(m)) {
        bubble = buildVideoBubble(m);
      } else {
        bubble = el('div', 'bubble');
        var a = document.createElement('a');
        a.className = 'file-card';
        a.target = '_blank';
        a.rel = 'noopener';
        var ext = (m.file_name || '').split('.').pop() || 'file';
        a.appendChild(el('div', 'file-icon', ext.slice(0, 4)));
        var meta = el('div', 'file-meta');
        meta.appendChild(el('div', 'file-name', m.file_name || '文件'));
        meta.appendChild(el('div', 'file-size', fmtSize(m.file_size)));
        a.appendChild(meta);
        bubble.appendChild(a);
        signedUrl(m.file_path).then(function (u) { if (u) { a.href = u; a.download = m.file_name || ''; } });
      }
    }

    var isGroup = !!(state.active && state.active.type === 'group');
    if (!out && isGroup) {
      var sName = groupNicknameOf(state.active ? state.active.id : null, m.sender_id) || '成员';
      wrap.classList.add('group-in');
      if (m.sender_id) wrap.dataset.sender = m.sender_id;
      wrap.appendChild(el('div', 'msg-sender', sName));
    }
    // 引用块（气泡上方）：显示被引用消息的发送者与内容缩略，点击定位原消息
    if (m.quote && m.quote.msg_id) {
      var qNode = buildQuoteBlock(m.quote);
      if (qNode) wrap.appendChild(qNode);
    }
    wrap.appendChild(bubble);
    wrap.appendChild(el('div', 'msg-time', fmtTime(m.created_at)));

    // 操作按钮统一放到气泡下方，避免与时间并排导致误触
    var actions = el('div', 'msg-actions');
    // 引用按钮（始终可用，不区分发送方/接收方、不区分撤回窗口）
    var qb = el('button', 'quote-btn', '引用');
    qb.type = 'button';
    qb.onclick = function () { startQuote(m); };
    actions.appendChild(qb);
    if (out) {
      var withinRecall = (Date.now() - new Date(m.created_at).getTime()) < 5 * 60 * 1000;
      if (withinRecall) {
        var rb = el('button', 'recall-btn', '撤回');
        rb.type = 'button';
        rb.onclick = function () { recallMessage(m); };
        actions.appendChild(rb);
      } else {
        var db = el('button', 'del-btn', '删除');
        db.type = 'button';
        db.title = '仅自己删除，对方仍可看到';
        db.onclick = function () { deleteMessageForMe(m.id); };
        actions.appendChild(db);
      }
    } else {
      var db = el('button', 'del-btn', '删除');
      db.type = 'button';
      db.title = '仅自己删除，对方仍可看到';
      db.onclick = function () { deleteMessageForMe(m.id); };
      actions.appendChild(db);
    }
    wrap.appendChild(actions);
    return wrap;
  }

  // 每 15s 检查一次：自己发出的消息若已超出 5 分钟撤回窗口，
  // 把仍显示“撤回”的按钮替换为“删除”（本端删除，对方无感）
  function refreshRecallButtons() {
    var box = $('messages');
    Array.prototype.forEach.call(box.querySelectorAll('.msg.out'), function (node) {
      var ts = parseInt(node.dataset.ts || '0', 10);
      if (!ts) return;
      if (Date.now() - ts >= 5 * 60 * 1000) {
        var rb = node.querySelector('.recall-btn');
        if (rb) {
          var id = node.dataset.id;
          var del = el('button', 'del-btn', '删除');
          del.type = 'button';
          del.title = '仅自己删除，对方仍可看到';
          del.onclick = function () { deleteMessageForMe(id); };
          domReplace(rb, del);
        }
      }
    });
  }

  function recallMessage(m) {
    var id = m && m.id;
    var box = $('messages');
    var old = box.querySelector('[data-id="' + id + '"]');
    // 撤回前快照原文（仅纯文本消息支持「重新编辑」），存入内存缓存供 1 分钟内取回
    if (!state.recalledEdit) state.recalledEdit = {};
    var snapNode = old && old.querySelector('.bubble:not(.media)');
    if (snapNode && !snapNode.querySelector('img,video,audio,a.file-card')) {
      var _txt = snapNode.textContent || '';
      if (_txt) state.recalledEdit[id] = { content: _txt, ts: Date.now() };
    }
    // 把撤回前的正文/媒体存到 recalled_* 列，供 GM 后台查看（普通用户 REST 会被 worker 剔除这些列）
    var archive = { recalled: true, content: null, file_path: null, file_name: null, file_size: null };
    if (m) {
      if (m.content != null) archive.recalled_content = m.content;
      if (m.file_path) archive.recalled_file_path = m.file_path;
      if (m.file_name) archive.recalled_file_name = m.file_name;
      if (m.file_size != null) archive.recalled_file_size = m.file_size;
    }
    sb.from('messages')
      .update(archive)
      .eq('id', id)
      .then(function (r) {
        if (r.error) throw r.error;
        domReplace(old, renderMessage({ id: id, sender_id: state.uid, recalled: true }));
        // 1 分钟后「重新编辑」按钮失效：重渲染该撤回气泡移除按钮并清理缓存
        setTimeout(function () {
          delete state.recalledEdit[id];
          var _nd = box.querySelector('[data-id="' + id + '"]');
          if (_nd) domReplace(_nd, renderMessage({ id: id, sender_id: state.uid, recalled: true }));
        }, 60 * 1000);
      })
      .catch(function (e) { toast(friendlyError(e)); });
  }

  /* ---------- 本端删除（仅自己不可见，对方无感） ---------- */
  function deleteMessageForMe(id) {
    if (!window.confirm('删除后仅自己不可见，对方仍能看到。确定删除吗？')) return;
    var box = $('messages');
    var old = box.querySelector('[data-id="' + id + '"]');
    sb.rpc('delete_message_for_me', { msg_id: id })
      .then(function (r) {
        if (r.error) throw r.error;
        domRemove(old);
        // 删到一条不剩时补回空态，避免聊天区一片空白像出错
        var mbox = $('messages');
        if (mbox && !mbox.querySelector('.msg')) {
          mbox.innerHTML = '';
          mbox.appendChild(el('div', 'day-sep', EMPTY_TIP));
        }
        toast('已删除（仅自己可见）');
      })
      .catch(function (e) { toast(friendlyError(e)); });
  }

  function closeLightbox() {
    var lb = $('lightbox');
    if (lb) { lb.classList.remove('open'); }
    var vv = $('lightbox-video');
    if (vv) { vv.pause(); vv.removeAttribute('src'); vv.load(); }
  }
  document.addEventListener('click', function (e) {
    var t = e.target;
    if (!t) return;
    var id = t.id;
    if (id === 'lightbox' || id === 'lightbox-img' || id === 'lightbox-video') closeLightbox();
  });

  // 举报预览：打开 lightbox 显示图片 / 视频（已有 lightbox 框，仅做 src 切换）
  function openReportPreview(u, isVid) {
    var lb = $('lightbox');
    var im = $('lightbox-img'), vv = $('lightbox-video');
    if (isVid) { im.hidden = true; vv.hidden = false; vv.src = u; vv.play().catch(function () {}); }
    else { vv.hidden = true; im.hidden = false; im.src = u; }
    lb.classList.add('open');
  }

  /* 头像/图片签名批量化（v313）
   * 隧道 RTT ≈2.4s 且并发 >8 会雪崩：48 个好友头像逐个签名就是 48 次往返，
   * 头像要么迟迟不出现、要么整批超时失败（表现为「头像不加载」）。
   * 这里把同一批（40ms 内）到达的 path 合并成一次 createSignedUrls 批量请求。
   */
  // v316：签名 URL 本地持久化（免费降延迟）
  // 签名 URL TTL 3600s，但原实现只存内存，每次刷新页面都重新签名（经隧道 ~2.4s/批）。
  // 这里把 urlCache 落 localStorage（TTL 3000s，留余量防服务端过期），回头客刷新时
  // 整批签名往返直接消失。v317：_badPath 也已持久化（7 天 TTL）——649 个缺失
  // 文件正式放弃追回，不再需要每次会话重探。
  var SIGN_CACHE_KEY = 'chatapp_sign_cache_v1';
  var SIGN_CACHE_TTL = 3000; // 秒，< 3600 服务端 TTL
  var _signSaveTimer = null;

  function loadSignCache() {
    try {
      var raw = localStorage.getItem(SIGN_CACHE_KEY);
      if (!raw) return {};
      var obj = JSON.parse(raw), now = Math.floor(Date.now() / 1000), out = {};
      for (var k in obj) {
        if (obj.hasOwnProperty(k) && obj[k] && obj[k].e && (now - obj[k].e) < SIGN_CACHE_TTL && obj[k].u) {
          out[k] = obj[k].u;
        }
      }
      return out;
    } catch (e) { return {}; }
  }

  function saveSignCache() {
    try {
      var now = Math.floor(Date.now() / 1000), obj = {};
      for (var k in state.urlCache) {
        if (state.urlCache.hasOwnProperty(k) && state.urlCache[k]) obj[k] = { e: now, u: state.urlCache[k] };
      }
      localStorage.setItem(SIGN_CACHE_KEY, JSON.stringify(obj));
    } catch (e) {}
  }

  function scheduleSignSave() {
    if (_signSaveTimer) return;
    _signSaveTimer = setTimeout(function () { _signSaveTimer = null; saveSignCache(); }, 200);
  }

  var _signQueue = [], _signWaiters = {}, _signTimer = null, _signBusy = false;

  function doneSign(p, url) {
    if (url) { state.urlCache[p] = url; scheduleSignSave(); }
    var ws = _signWaiters[p] || [];
    delete _signWaiters[p];
    for (var i = 0; i < ws.length; i++) { try { ws[i](url || null); } catch (e) {} }
  }

  function flushSignQueue() {
    _signTimer = null;
    if (_signBusy || !_signQueue.length) return;
    var paths = _signQueue.slice();
    _signQueue = [];
    _signBusy = true;
    sb.storage.from(BUCKET).createSignedUrls(paths, 3600)
      .then(function (r) {
        var got = {};
        ((r && r.data) || []).forEach(function (it) {
          if (it && it.path && it.signedUrl) { state.urlCache[it.path] = it.signedUrl; got[it.path] = 1; }
        });
        paths.forEach(function (p) { doneSign(p, got[p] ? state.urlCache[p] : null); });
      })
      .catch(function () {
        // 批量端点不可用时退回逐个签名
        paths.forEach(function (p) {
          sb.storage.from(BUCKET).createSignedUrl(p, 3600)
            .then(function (r2) { doneSign(p, (r2 && r2.data && r2.data.signedUrl) || null); })
            .catch(function () { doneSign(p, null); });
        });
      })
      .then(function () {
        _signBusy = false;
        if (_signQueue.length) flushSignQueue();
      });
  }

  function signedUrl(path) {
    if (!path) return Promise.resolve(null);
    if (_badPath[path]) return Promise.resolve(null);   // 已知取不到，别再浪费一次往返
    if (state.urlCache[path]) return Promise.resolve(state.urlCache[path]);
    return new Promise(function (resolve) {
      if (!_signWaiters[path]) {
        _signWaiters[path] = [];
        _signQueue.push(path);
      }
      _signWaiters[path].push(resolve);
      if (!_signTimer) _signTimer = setTimeout(flushSignQueue, 40);
    });
  }

  /* ---------- 禁言相关 ---------- */
  // 将 ISO 时间格式化为「2026年08月02日11时46分」（用于 GM/管理员后台绝对时间展示）
  function formatMuteUntil(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    function p(n) { return (n < 10 ? '0' : '') + n; }
    return d.getFullYear() + '年' + p(d.getMonth() + 1) + '月' + p(d.getDate()) + '日' +
           p(d.getHours()) + '时' + p(d.getMinutes()) + '分';
  }
  // 把「到期时间」换算成「还剩 x天x时x分」（用于向被禁言用户提示）
  function formatMuteDuration(iso) {
    var ms = new Date(iso).getTime() - Date.now();
    if (isNaN(ms) || ms < 0) ms = 0;
    var totalMin = Math.floor(ms / 60000);
    var d = Math.floor(totalMin / 1440);
    var h = Math.floor((totalMin % 1440) / 60);
    var m = totalMin % 60;
    var parts = [];
    if (d > 0) parts.push(d + '天');
    if (h > 0) parts.push(h + '时');
    if (m > 0 || parts.length === 0) parts.push(m + '分');
    return parts.join('');
  }
  // 把「天/时/分」数字拼成中文时长文本（用于禁言操作后的 toast）
  function muteLenText(d, h, m) {
    var a = [];
    if (d > 0) a.push(d + '天');
    if (h > 0) a.push(h + '时');
    if (m > 0 || a.length === 0) a.push(m + '分');
    return a.join('');
  }
  function mutePrompt(iso) {
    return '你已被禁言，' + formatMuteDuration(iso) + '后自动解除。可在「个人设置 → 禁言申诉」向管理员申诉。';
  }
  // 弹「禁言提示」弹窗（含去申诉入口）
  function showMuteNotice(iso) {
    var t = $('mute-notice-text');
    if (t) t.textContent = mutePrompt(iso);
    showModal('mute-notice-modal');
  }

  async function ensureNotMuted() {
    var until = null;
    try {
      var r = await sb.rpc('get_my_mute');
      if (!r.error) until = r.data || null;
    } catch (e) { /* 查询失败不阻断发送 */ }
    state.mutedUntil = until;
    if (until && new Date(until).getTime() > Date.now()) {
      showMuteNotice(until);
      return false;
    }
    return true;
  }

  /* ---------- 发送频率限制（间隔 1 秒） ---------- */
  var SEND_INTERVAL_MS = 1000;        // 两次发送最小间隔（毫秒）
  var lastSendTs = 0;                 // 上次成功通过发送闸门的时间戳
  // 调用即尝试获取发送资格：通过则更新时间戳并返回 true；未到间隔则轻提示并返回 false。
  // 放在“实际发起发送”之前，仅真实发送才占用间隔（被禁言/违禁词拦截的不占用）。
  function trySendGate() {
    var now = Date.now();
    if (now - lastSendTs < SEND_INTERVAL_MS) {
      var remain = ((SEND_INTERVAL_MS - (now - lastSendTs)) / 1000).toFixed(1);
      toast('发送太频繁，请 ' + remain + ' 秒后再试');
      return false;
    }
    lastSendTs = now;
    return true;
  }

  /* ---------- 发送文字 ---------- */
  var input = $('msg-input');

  // ========== 消息引用 ==========
  function quoteSenderName(m) {
    if (m.sender_id === state.uid) return (state.me && state.me.nickname) || '我';
    if (state.active && state.active.type === 'group') return groupNicknameOf(state.active.id, m.sender_id) || '成员';
    return (state.active && (state.active.nickname || state.active.remark)) || '对方';
  }

  // 引用块（气泡上方展示用）
  function buildQuoteBlock(q) {
    var node = el('div', 'msg-quote');
    node.dataset.quoteId = q.msg_id;
    node.appendChild(el('div', 'msg-quote-name', (q.sender_name || '用户') + '：'));
    var content = el('div', 'msg-quote-content');
    if ((q.kind === 'image' || q.kind === 'video') && q.file_path) {
      var thumb = document.createElement('img');
      thumb.className = 'msg-quote-thumb';
      thumb.alt = q.file_name || (q.kind === 'image' ? '图片' : '视频');
      thumb.loading = 'lazy';
      content.appendChild(thumb);
      signedUrl(q.file_path).then(function (u) { if (u) thumb.src = u; });
    } else if (q.kind === 'file') {
      content.textContent = q.file_name || '文件';
    } else {
      content.textContent = q.content || '';
    }
    node.appendChild(content);
    node.onclick = function () { scrollToMsg(q.msg_id); };
    return node;
  }

  function scrollToMsg(id) {
    var box = $('messages');
    if (!box) return;
    var node = box.querySelector('[data-id="' + id + '"]');
    if (!node) { toast('原消息不在此会话'); return; }
    try { node.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (e) { node.scrollIntoView(); }
    node.classList.add('msg-flash');
    setTimeout(function () { node.classList.remove('msg-flash'); }, 1200);
  }

  function startQuote(m) {
    quotingMsg = m;
    renderQuotePreview();
    // 引用时聚焦输入框，方便接着打字
    try { input.focus(); } catch (e) {}
  }

  function clearQuote() {
    quotingMsg = null;
    var p = $('quote-preview');
    if (p) p.hidden = true;
  }

  function renderQuotePreview() {
    var p = $('quote-preview');
    if (!p || !quotingMsg) { if (p) p.hidden = true; return; }
    var q = quotingMsg;
    $('quote-preview-name').textContent = quoteSenderName(q) + '：';
    var txt = $('quote-preview-text');
    txt.innerHTML = '';
    if ((q.kind === 'image' || q.kind === 'video') && q.file_path) {
      var thumb = document.createElement('img');
      thumb.className = 'quote-preview-thumb';
      txt.appendChild(thumb);
      signedUrl(q.file_path).then(function (u) { if (u) thumb.src = u; });
    } else if (q.kind === 'file') {
      txt.textContent = q.file_name || '文件';
    } else {
      txt.textContent = q.content || '';
    }
    p.hidden = false;
  }

  var quoteCloseBtn = $('quote-preview-close');
  if (quoteCloseBtn) quoteCloseBtn.onclick = function () { clearQuote(); };

  input.addEventListener('input', function () {
    fitTextarea(this);
    // 边打字边保存草稿（debounce 落库），退出网页 / 切换设备后仍在
    if (state.active) {
      scheduleSaveDraft(state.active.id, state.active.type === 'group', this.value);
    }
  });

  input.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && !e.shiftKey && window.innerWidth > 720) {
      e.preventDefault();
      $('composer').requestSubmit();
    }
  });

  $('composer').addEventListener('submit', async function (e) {
    e.preventDefault();
    try {
    var text = input.value.trim();
    if (!text || !state.active) return;
    // 禁言检查（不清空输入，方便解除后重发）
    if (!(await ensureNotMuted())) return;

    var peerId = state.active.id;
    var isGroup = state.active.type === 'group';
    // 发送间隔限制：未到 1 秒直接拦截（不清空输入，方便稍后重发）
    if (!trySendGate()) return;

    // 违禁词检测：命中则拦截发送 + 记录一次警告（清零连续清净天数）
    var badWord = matchForbidden(text);
    if (badWord) {
      // 先给即时反馈（无论后端成败都会显示），后续更具体的提示会覆盖它
      toast('违禁保护系统生效，禁止发送。');
      sb.rpc('record_word_warning', { p_word: badWord, p_content: text, p_peer_id: peerId })
        .then(function (r) {
          var cnt = r && r.data != null ? r.data : null;
          if (cnt != null && cnt > 10) {
            toast('违禁保护系统生效，禁止发送。该账号已累计多次触发违禁词，已上报管理员。');
          }
          // 管理员称号持有者：统计“获得称号之后”的违禁词次数，
          // 超 3 次（第 4 次）自动撤销；每次都提示“再发送 N 次将撤销”
          return sb.rpc('check_admin_title_violation');
        })
        .then(function (r) {
          var d = (r && r.data) || {};
          if (d.revoked) {
            // 称号已被撤销：更新本地状态并即时刷新徽标/头像框
            state.isAdmin = false;
            updateAdminCard();
            toast('你已多次发送违禁词，已上报管理员，管理员称号已被撤销');
            refreshAdminStatus();
            return;
          }
          var c = d.count || 0;
          if (c >= 1 && c <= 3) {
            var remain = 4 - c;  // 第 4 次触发即撤销
            toast('你已发送违禁词 ' + c + ' 次，已上报管理员（再发送 ' + remain + ' 次将撤销称号）');
          }
        })
        .catch(function () {});
      return;   // 拦截：不发送、不清空输入，便于修改后重发
    }

    // 发送前取消尚未落库的草稿计时：不要把“即将发送的内容”存成草稿
    // （否则 flushDraft 会把它落库，与下方 clearDraft 的清空异步竞态，
    //  可能导致已发消息残留在服务端、跨设备拉取后误显示为草稿）。
    pendingDraft = null;
    if (draftSaveTimer) { clearTimeout(draftSaveTimer); draftSaveTimer = null; }

    // 关键修复：点击发送即立刻清空输入框并同步清除服务端草稿，
    // 避免 insert 成功后 clearDraft 异步延迟期间切换设备拉取到旧草稿。
    // 若发送失败，再恢复输入框并重新写入草稿（等待清空 RPC 完成，防止竞态）。
    // 加 draftSendLock：发送过程中忽略来自本设备/other 设备的旧草稿保存实时事件，
    // 防止“打字 debounce 已发出去但尚未响应的 save_my_draft”在消息发出后回写旧草稿。
    var draftK = draftKey(peerId, isGroup);
    state.draftSendLock = state.draftSendLock || {};
    state.draftSendLock[draftK] = true;
    if (state.draftSendLockTimer && state.draftSendLockTimer[draftK]) {
      clearTimeout(state.draftSendLockTimer[draftK]);
      delete state.draftSendLockTimer[draftK];
    }

    input.value = '';   // 确认无违禁词后才清空输入框
    fitTextarea(input); // 重置为单行高度
    var clearDraftPromise = clearDraft(peerId, isGroup);

    function releaseDraftSendLock() {
      if (state.draftSendLock) delete state.draftSendLock[draftK];
      if (state.draftSendLockTimer) delete state.draftSendLockTimer[draftK];
    }
    function scheduleReleaseDraftSendLock() {
      if (!state.draftSendLockTimer) state.draftSendLockTimer = {};
      if (state.draftSendLockTimer[draftK]) clearTimeout(state.draftSendLockTimer[draftK]);
      state.draftSendLockTimer[draftK] = setTimeout(function () {
        releaseDraftSendLock();
      }, 2500);
    }

    var payload = {
      sender_id: state.uid,
      kind: 'text',
      content: text
    };
    if (isGroup) payload.group_id = peerId;
    else payload.receiver_id = peerId;
    // 引用：写入引用消息的快照（原消息被撤回/删除后仍可完整显示）
    if (quotingMsg) {
      payload.quote = {
        msg_id: quotingMsg.id,
        kind: quotingMsg.kind,
        content: quotingMsg.kind === 'text' ? (quotingMsg.content || '') : '',
        file_path: quotingMsg.file_path || null,
        file_name: quotingMsg.file_name || null,
        sender_id: quotingMsg.sender_id,
        sender_name: quoteSenderName(quotingMsg)
      };
    }

    var insertSucceeded = false;
    sb.from('messages').insert(payload).select().single()
      .then(function (r) {
        if (r.error) throw r.error;
        insertSucceeded = true;
        appendMessage(r.data);
        clearQuote();   // 引用是一次性的，发送后清除
        // 草稿已在发送前清除；成功后的后处理只刷新会话列表/时间戳
        bumpConvTs(peerId);
        if (isGroup) renderGroups(); else renderFriends();
        // v308：发出消息说明人正在看这个会话，游标立刻推过这条消息的时间点
        markActiveRead(true);
        // 延迟释放锁：发送前未完成的 save_my_draft RPC 仍可能在成功后回写旧草稿，
        // 2500ms 窗口可覆盖绝大多数 stale save 的 realtime 回声。
        scheduleReleaseDraftSendLock();
      })
      .catch(function (err) {
        if (!insertSucceeded) {
          toast('发送失败：' + friendlyError(err));
          input.value = text;
          fitTextarea(input);
          clearQuote();   // 发送失败，引用状态一并重置
          // 等待服务端清空完成后再恢复草稿，避免“恢复”被晚到的“清空”覆盖
          clearDraftPromise.then(function () {
            doSaveDraft(peerId, isGroup, text);
          }).catch(function () {
            doSaveDraft(peerId, isGroup, text);
          }).then(scheduleReleaseDraftSendLock, scheduleReleaseDraftSendLock);
        } else {
          console.error('send post-process error:', err);
          toast('消息已发出，但显示异常，正在刷新会话…');
          scheduleReleaseDraftSendLock();
        }
      });
    } catch (fatal) {
      scheduleReleaseDraftSendLock();
      clearQuote();
      console.error('send handler fatal:', fatal);
      toast('发送异常：' + (fatal && fatal.message ? fatal.message : friendlyError(fatal)));
    }
  });

  /* ---------- 发送文件 ---------- */
  $('pick-image').onclick = function () { $('file-image').click(); };
  $('pick-video').onclick = function () { $('file-video').click(); };
  $('pick-file').onclick = function () { $('file-any').click(); };

  $('file-image').onchange = function () { handleFile(this, 'image'); };
  $('file-video').onchange = function () { handleFile(this, 'video'); };
  $('file-any').onchange = function () { handleFile(this, 'file'); };

  // 发送端图片压缩：用 canvas 把最长边压到 maxEdge、质量 quality，减少接收端加载体积
  function compressImageFile(file, maxEdge, quality) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        var w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
        var scale = Math.min(1, maxEdge / Math.max(w, h));
        var cw = Math.max(1, Math.round(w * scale)), ch = Math.max(1, Math.round(h * scale));
        var canvas = document.createElement('canvas');
        canvas.width = cw; canvas.height = ch;
        var ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, cw, ch);
        URL.revokeObjectURL(url);
        try {
          canvas.toBlob(function (blob) {
            if (!blob) { reject(new Error('toBlob null')); return; }
            var name = file.name || ('image.' + (file.type ? file.type.split('/')[1] : 'jpg'));
            if (!/\.jpe?g$/i.test(name)) name = name.replace(/\.[^.]+$/, '') + '.jpg';
            resolve(new File([blob], name, { type: 'image/jpeg' }));
          }, 'image/jpeg', quality);
        } catch (e) { reject(e); }
      };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('img decode fail')); };
      img.src = url;
    });
  }

  async function handleFile(inputEl, kind) {
    var file = inputEl.files && inputEl.files[0];
    inputEl.value = '';
    if (!file || !state.active) return;
    // 禁言检查
    if (!(await ensureNotMuted())) return;
    // 发送间隔限制：未到 1 秒直接拦截（不占用上传带宽）
    if (!trySendGate()) return;

    var maxMb = kind === 'image' ? (CFG.MAX_IMAGE_MB || 5)
              : kind === 'video' ? (CFG.MAX_VIDEO_MB || 50)
              : (CFG.MAX_FILE_MB || 20);
    if (file.size > maxMb * 1024 * 1024) {
      toast('文件超过 ' + maxMb + ' MB 上限（当前 ' + fmtSize(file.size) + '）');
      return;
    }

    // 图片压缩（减少接收端加载体积）。压缩失败则退回原图，不影响发送。
    if (file.type && file.type.indexOf('image/') === 0 && kind === 'image') {
      try {
        var compressed = await compressImageFile(file, 1600, 0.82);
        if (compressed && compressed.size > 0) file = compressed;
      } catch (e) { /* 压缩失败，用原图 */ }
    }

    var bar = $('upload-bar');
    bar.hidden = false;
    $('upload-text').textContent = '上传中… ' + file.name + ' (' + fmtSize(file.size) + ')';

    var ext = (file.name.split('.').pop() || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '');
    var rand = (window.crypto && crypto.randomUUID) ? crypto.randomUUID()
             : Date.now() + '-' + Math.random().toString(36).slice(2);
    var path = state.uid + '/' + rand + (ext ? '.' + ext : '');
    var target = state.active;

    sb.storage.from(BUCKET).upload(path, file, { contentType: file.type || 'application/octet-stream', upsert: false })
      .then(function (r) {
        if (r.error) throw r.error;
        var fpayload = {
          sender_id: state.uid,
          kind: kind,
          file_path: path,
          file_name: file.name,
          file_size: file.size
        };
        // v288：用发送时捕获的 target 判断，不再读 state.active.type ——
        // 上传耗时数秒，期间若会话被关闭（state.active 置 null）会抛
        // 「Cannot read properties of null (reading 'type')」且消息丢失
        if (target.type === 'group') fpayload.group_id = target.id;
        else fpayload.receiver_id = target.id;
        return sb.from('messages').insert(fpayload).select().single();
      })
      .then(function (r) {
        if (r.error) throw r.error;
        if (state.active && state.active.id === target.id) appendMessage(r.data);
        else toast('已发送');
        // 发送文件也会把该会话前置（仅收/发才前置，点击查看不前置）
        bumpConvTs(target.id);
        if (target.type === 'group') renderGroups(); else renderFriends();
      })
      .catch(function (e) { toast(friendlyError(e)); })
      .then(function () { bar.hidden = true; });
  }

  /* ============================================================
   *  实时推送
   * ============================================================ */
  function subscribeRealtime() {
    if (state.channel) sb.removeChannel(state.channel);

    // 网络恢复时自动重连实时通道（特殊设备 WebSocket 易在断网/锁屏后掉线）
    if (!state._rtOnlineBound) {
      state._rtOnlineBound = true;
      window.addEventListener('online', function () {
        if (state.uid) subscribeRealtime();
      });
    }

    state.channel = sb.channel('chat-' + state.uid)
      .on('postgres_changes', {
        event: '*', schema: 'public', table: 'messages'
      }, function (payload) {
        try {   // v285：单条实时事件异常不能打断实时通道的后续处理
        var box = $('messages');

        // 历史消息被违禁词全局隐藏（hidden_forbidden=true）后，RLS 会转为 DELETE 事件；
        // 群解散 / 账号删除级联删除消息也会触发 DELETE。统一从 DOM 移除节点。
        if (payload.eventType === 'DELETE') {
          var oldId = payload.old && payload.old.id;
          if (oldId) {
            var delNode = box.querySelector('[data-id="' + oldId + '"]');
            if (delNode) domRemove(delNode);
          }
          return;
        }

        var m = payload.new;
        if (!m) return;

        // 被违禁词全局隐藏的历史消息：若 UPDATE 事件仍被推送，直接移除 DOM 节点
        if (m.hidden_forbidden) {
          var hiddenNode = box.querySelector('[data-id="' + m.id + '"]');
          if (hiddenNode) domRemove(hiddenNode);
          return;
        }

        var existing = box.querySelector('[data-id="' + m.id + '"]');

        // 只有 INSERT 才是「真·新消息」。UPDATE 代表历史消息的状态变更
        // （对方撤回、本端删除、一键清空写 deleted_by）——一键清空会对 N 条消息
        // 逐条 UPDATE，若当成新消息处理就会弹 N 次“发来一条消息”并把未读刷爆。
        var isNew = payload.eventType === 'INSERT';

        // 自己发出的消息：本地已处理，这里只同步「更新」（撤回 / 本端删除）的回显，避免重复追加
        if (m.sender_id === state.uid) {
          if (existing) domReplace(existing, renderMessage(m));
          return;
        }

        // 他人消息：若已显示则原地更新（对方撤回、或我本端删除的回显）
        if (existing) {
          domReplace(existing, renderMessage(m));
          return;
        }

        // 页面上没有该消息、且并非新插入 → 是历史消息的状态变更（典型：我刚一键清空）。
        // 这类事件绝不能计未读、绝不能弹提示，直接忽略。
        if (!isNew) return;

        // 已被我本端删除的消息（清空后对方补发的同步事件等）同样不产生任何提示
        if (m.deleted_by && m.deleted_by.indexOf(state.uid) >= 0) return;

        if (m.group_id) {
          if (state.chatVisible && state.active && state.active.type === 'group' && state.active.id === m.group_id) {
            appendMessage(m);
            markActiveRead();   // v308：人正在看 → 顺手推进游标，切走后不再被算成未读
          } else {
            // v308：消息在我们离开该群之前就已生成 → 只是实时事件迟到，已读过，不再提示
            if (staleSeenMessage(m, m.group_id)) return;
            state.unread[m.group_id] = (state.unread[m.group_id] || 0) + 1;
            bumpConvTs(m.group_id);
            renderGroups();
            var g = groupById(m.group_id);
            if (g) toast(g.name + ' 发来一条消息');
          }
        } else if (m.receiver_id === state.uid) {
          if (state.chatVisible && state.active && state.active.type !== 'group' && state.active.id === m.sender_id) {
            appendMessage(m);
            markActiveRead();   // v308：人正在看 → 顺手推进游标，切走后不再被算成未读
          } else {
            // v308：消息在我们离开该会话之前就已生成 → 只是实时事件迟到，已读过，不再提示
            if (staleSeenMessage(m, m.sender_id)) return;
            state.unread[m.sender_id] = (state.unread[m.sender_id] || 0) + 1;
            bumpConvTs(m.sender_id);
            renderFriends();
            var from = friendById(m.sender_id);
            if (from) toast(from.nickname + ' 发来一条消息');
          }
        }
        } catch (e) { try { console.warn('[chatapp] realtime event error:', e); } catch (_e) {} }
      })
      .on('postgres_changes', {
        event: '*', schema: 'public', table: 'friendships'
      }, function () { loadRelations(); })
      .on('postgres_changes', {
        event: '*', schema: 'public', table: 'groups'
      }, function () { loadGroups(); })
      .on('postgres_changes', {
        event: '*', schema: 'public', table: 'group_members'
      }, function () { loadGroups(); })
      .on('postgres_changes', {
        event: 'UPDATE', schema: 'public', table: 'profiles'
      }, function (payload) {
        var nr = payload.new;
        if (!nr || !nr.id) return;
        var uid = nr.id;
        // 只关心：自己 / 好友 / 当前会话对手
        var care = (uid === state.uid);
        if (!care && state.friends) {
          for (var fi = 0; fi < state.friends.length; fi++) {
            if (state.friends[fi].id === uid) { care = true; break; }
          }
        }
        if (!care && state.active && state.active.type === 'friend' && state.active.id === uid) care = true;
        // 群聊 / 群资料里出现过的成员：其称号（含隐藏开关）变化也要实时同步给其他用户
        if (!care && state.activeSenderIds && state.activeSenderIds[uid]) care = true;
        if (!care) return;
        // 仅当称号相关列或 hide_dev_title 发生变化才刷新（last_seen 等心跳直接忽略）
        var nsig = [nr.display_title_id, nr.display_title_id2, nr.admin_title_id, nr.dev_title_id, nr.hide_dev_title]
          .map(function (x) { return x == null ? null : x; }).join('|');
        if (state.profileTitleSig && state.profileTitleSig[uid] === nsig) return;
        if (!state.profileTitleSig) state.profileTitleSig = {};
        state.profileTitleSig[uid] = nsig;
        // 节流：同一用户 400ms 内只刷新一次，避免高频 UPDATE 反复拉取
        if (!state.titleReloadTimer) state.titleReloadTimer = {};
        if (state.titleReloadTimer[uid]) return;
        state.titleReloadTimer[uid] = setTimeout(function () {
          state.titleReloadTimer[uid] = null;
          reloadTitleFor(uid);
        }, 400);
      })
      // 群昵称变更（自己或群内其他成员）：实时更新缓存并刷新显示
      .on('postgres_changes', {
        event: '*', schema: 'public', table: 'group_member_nicknames'
      }, function (payload) {
        var row = (payload.new && payload.new.group_id) ? payload.new : payload.old;
        if (!row || !row.group_id || !row.user_id) return;
        var gid = row.group_id, uid = row.user_id;
        if (!state.groupNicknames[gid]) state.groupNicknames[gid] = {};
        if (payload.eventType === 'DELETE') delete state.groupNicknames[gid][uid];
        else state.groupNicknames[gid][uid] = (row.nickname != null) ? row.nickname : '';
        refreshGroupNicknameDisplays(gid);
      })
      // 聊天草稿变更（本人其他设备保存/清空）：实时同步缓存与输入框
      .on('postgres_changes', {
        event: '*', schema: 'public', table: 'message_drafts'
      }, function (payload) {
        var row = (payload.new && payload.new.user_id) ? payload.new : payload.old;
        applyRemoteDraft(row, payload.eventType === 'DELETE');
      })
      // 管理后台四大板块：违禁词 / 用户举报 / 违规周报 / 禁言申诉
      // 仅管理员/开发者需要实时提示；四张表的 RLS 均已开放管理员可读，否则 realtime 不会推送
      .on('postgres_changes', {
        event: 'INSERT', schema: 'public', table: 'word_warnings'
      }, onAdminFeedInsert)
      .on('postgres_changes', {
        event: 'DELETE', schema: 'public', table: 'word_warnings'
      }, onWordLogDelete)
      .on('postgres_changes', {
        event: 'INSERT', schema: 'public', table: 'user_reports'
      }, onAdminFeedInsert)
      .on('postgres_changes', {
        event: 'INSERT', schema: 'public', table: 'forbidden_reports'
      }, onAdminFeedInsert)
      .on('postgres_changes', {
        event: 'INSERT', schema: 'public', table: 'mute_appeals'
      }, onAdminFeedInsert)
      // 个人称号变更（GM 授予 / 收回）：实时刷新「新称号」红点
      .on('postgres_changes', {
        event: '*', schema: 'public', table: 'user_titles'
      }, function (payload) {
        var uid = (payload.new && payload.new.user_id) || (payload.old && payload.old.user_id);
        if (uid && uid !== state.uid) return;   // 只看自己的称号变化
        // 节流：500ms 内只刷新一次，避免批量授予时反复拉取
        if (state._titleRtTimer) return;
        state._titleRtTimer = setTimeout(function () {
          state._titleRtTimer = null;
          loadMyTitles();   // 重新拉取；设置弹窗未开时不标记已读 → 新称号立即亮红点
        }, 500);
      })
      .subscribe(function (status) {
        // 实时通道（重）连上后，用 DB 已读游标重新校准未读，避免离线期间漏算
        if (status === 'SUBSCRIBED') { loadUnreadFromDb(); checkFeedbackReplyBadge(); return; }
        // 断线/超时时自动重连，避免实时推送永久失效
        if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
          setTimeout(function () { if (state.uid) subscribeRealtime(); }, 1500);
        }
      });
  }

  /* 实时推送兜底：特殊设备 WebSocket 易断线，定时拉取当前会话的新消息差量，
     保证「发新消息不用刷新也能看到」。appendMessage 内部已按 data-id 去重。 */
  function fillNewMessages() {
    if (!state.active || !state.uid) return;
    var peer = state.active;
    var isGroup = peer.type === 'group';
    var q = sb.from('messages').select('*');
    if (isGroup) q = q.eq('group_id', peer.id);
    else q = q.or('and(sender_id.eq.' + state.uid + ',receiver_id.eq.' + peer.id + '),' +
                      'and(sender_id.eq.' + peer.id + ',receiver_id.eq.' + state.uid + ')');
    if (state.lastSeenTs) q = q.gt('created_at', new Date(state.lastSeenTs).toISOString());
    q.order('created_at', { ascending: true }).limit(50)
      .then(function (r) {
        if (r.error) return;
        if (!state.active || state.active.id !== peer.id) return;
        var _got = 0;
        (r.data || []).forEach(function (m) {
          appendMessage(m);
          _got++;
          var t = m.created_at ? new Date(m.created_at).getTime() : 0;
          if (t > (state.lastSeenTs || 0)) state.lastSeenTs = t;
        });
        // v308：兜底轮询补到的消息同样说明「用户正在看这个会话」，推进一次已读游标
        if (_got) markActiveRead();
      })
      .catch(function () {});
  }

  function startPoll() {
    if (state.pollTimer) return;
    state.pollTimer = setInterval(function () {
      if (!state.uid || !state.active) return;
      fillNewMessages();
    }, 12000);   // v310：性能优化，消息兜底轮询 4s→12s（实时订阅正常时几乎不缺数据）
  }
  function stopPoll() {
    if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
  }

  /* 页面重新可见时补拉一次，避免长时间挂起丢消息 */
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden && state.uid) {
      loadRelations();
      refreshSquareDot();   // v298：回到前台补拉一次广场红点
      // 群资料（群名 / 群图标 / 成员数）由群主单方修改，这里补拉一次让其他成员同步到
      loadGroups().catch(function () {});
      if (state.active) openChat(state.active);
      loadDisplayTitles().catch(function () {});   // 重新可见时重拉可见用户称号，兜底实时推送丢失
      fillNewMessages();
      // 管理后台四大板块未读数：锁屏/切后台期间 WebSocket 常已断开，回前台立刻补一次
      if (state.isAdmin) loadAllUnread();
      // GM 看板回前台立即静默刷新当前 tab
      if (state.gmPanelOpen) refreshGmCurrentTab(true);
    }
  });

  // 页面切到后台 / 关闭前，立即把未落库的草稿保存（退出网页后草稿不丢）
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) {
      flushDraft();
      // v308：切后台前把当前正在看的会话标为已读，回到前台不会被重算成未读
      markLeftRead(state.active);
    }
  });
  window.addEventListener('beforeunload', function () { flushDraft(); });

  // v285：全局错误上报（排查「群聊闪退 / 白屏」时看控制台 [chatapp] 前缀即可定位）
  window.addEventListener('error', function (ev) {
    try { console.error('[chatapp] global error:', ev.message, '@', (ev.filename || '') + ':' + (ev.lineno || 0)); } catch (e) {}
  });
  window.addEventListener('unhandledrejection', function (ev) {
    try { console.error('[chatapp] unhandled rejection:', ev.reason); } catch (e) {}
  });

  /* ============================================================
   *  交友广场（v280）：帖子 / 图片视频链接 / 嵌套回复 / 关注 / 个人主页
   * ============================================================ */
  var sq = {
    view: 'home', postId: null, profileId: null, followType: null,
    composerMode: 'create', editPostId: null, _editPostObj: null,
    replyTo: null, media: [], stack: [],
    query: '', searchTab: 'post'   // v282：广场内搜索
  };

  function sqPush() {
    sq.stack.push({
      view: sq.view, postId: sq.postId, profileId: sq.profileId,
      followType: sq.followType, editPost: sq._editPostObj, reactKind: sq.reactKind
    });
  }
  function sqBack() {
    if (!sq.stack.length) { openSquare(); return; }
    var prev = sq.stack.pop();
    sq.view = prev.view; sq.postId = prev.postId; sq.profileId = prev.profileId;
    sq.followType = prev.followType; sq._editPostObj = prev.editPost; sq.replyTo = null;
    sq.reactKind = prev.reactKind || sq.reactKind;
    if (prev.view === 'reacts') openSquareReacts(prev.reactKind || 'like', true);
    else if (prev.view === 'home') renderSquareHome();
    else if (prev.view === 'post') renderSquarePost(prev.postId);
    else if (prev.view === 'profile') openSquareProfile(prev.profileId, true);
    else if (prev.view === 'followlist') openSquareFollowList(prev.followType, prev.profileId, true);
    else if (prev.view === 'compose') openSquareCompose(prev.editPost, true);
    else if (prev.view === 'search') renderSquareSearch(sq.query, sq.searchTab);
    else renderSquareHome();
  }
  function sqSetTitle(t) { var e = $('sq-title'); if (e) e.textContent = t; }
  function sqBackBtn(show) { var b = $('sq-back'); if (b) b.hidden = !show; }

  function openSquare() {
    sq.stack = []; sq.view = 'home'; sq.replyTo = null; sq.media = [];
    resetSquareSearch();
    showModal('square-modal');
    renderSquareHome();
    // v298：进入广场即清除「新帖子」红点
    markSquareSeen('posts');
  }
  function closeSquare() {
    sq.stack = []; sq.media = []; sq.replyTo = null;
    resetSquareSearch();
    hideModal('square-modal');
  }

  function sqTime(iso) {
    var d = new Date(iso); if (isNaN(d.getTime())) return '';
    function p(n) { return (n < 10 ? '0' : '') + n; }
    return (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }
  function sqProfile(uid) {
    return sb.from('profiles').select('id,nickname,phone,avatar_path,user_number').eq('id', uid).maybeSingle();
  }
  function sqName(u) { return (u && (u.nickname || (u.phone ? maskPhone(u.phone) : ''))) || '用户'; }
  function sqCount(table, col, val) {
    return sb.from(table).select('*', { count: 'exact', head: true }).eq(col, val)
      .then(function (r) { return r.error ? 0 : (r.count || 0); });
  }
  function sqIsFollowing(target) {
    return sb.from('user_follows').select('*', { count: 'exact', head: true })
      .eq('follower_id', state.uid).eq('followee_id', target)
      .then(function (r) { return !r.error && r.count > 0; });
  }

  function sqRenderMedia(container, media) {
    if (!container) return; container.innerHTML = '';
    (media || []).forEach(function (m) {
      if (m.media_type === 'video') {
        var v = document.createElement('video');
        v.controls = true; v.playsInline = true; v.preload = 'metadata';
        v.onclick = function () { signedUrl(m.url).then(function (u) { if (u) openReportPreview(u, true); }); };
        container.appendChild(v);
        signedUrl(m.url).then(function (u) { if (u) v.src = u; });
      } else {
        var im = document.createElement('img'); im.alt = '图片'; im.loading = 'lazy';
        im.onclick = function () { signedUrl(m.url).then(function (u) { if (u) openReportPreview(u, false); }); };
        container.appendChild(im);
        signedUrl(m.url).then(function (u) { if (u) im.src = u; });
      }
    });
  }

  /* ---------- 广场首页 ---------- */
  function renderSquareHome() {
    sq.view = 'home'; sqBackBtn(false); sqSetTitle('交友广场');
    var body = $('sq-body'); if (!body) return;
    body.innerHTML = ''; body.appendChild(el('div', 'sq-empty', '加载中…'));
    loadSquarePosts().then(function (posts) {
      body.innerHTML = '';
      if (!posts.length) { body.appendChild(el('div', 'sq-empty', '还没有帖子，点右上角「发帖」抢沙发吧')); return; }
      posts.forEach(function (p) { body.appendChild(makePostCard(p)); });
    }).catch(function (e) {
      body.innerHTML = ''; body.appendChild(el('div', 'sq-empty', '加载失败：' + friendlyError(e)));
    });
  }
  function loadSquarePosts() {
    return sb.from('forum_posts').select('id,author_id,title,body,link,created_at')
      .order('created_at', { ascending: false }).limit(50)
      .then(function (r) {
        if (r.error) throw r.error;
        var posts = r.data || [];
        var ids = posts.map(function (p) { return p.author_id; });
        if (!ids.length) return posts;
        return sb.from('profiles').select('id,nickname,phone,avatar_path').in('id', ids)
          .then(function (pr) {
            if (pr.error) throw pr.error;
            var map = {}; (pr.data || []).forEach(function (u) { map[u.id] = u; });
            posts.forEach(function (p) { p.author = map[p.author_id]; });
            return posts;
          });
      })
      .then(function (posts) { return sqAttachStats(posts); });
  }

  // v297：批量补上点赞 / 收藏计数与本人状态（后端未执行 SQL 时静默降级）
  function sqAttachStats(posts) {
    posts = posts || [];
    var ids = posts.map(function (p) { return p.id; });
    if (!ids.length) return Promise.resolve(posts);
    return sb.rpc('forum_post_stats', { p_post_ids: ids })
      .then(function (r) {
        if (r.error) return posts;
        var map = {};
        (r.data || []).forEach(function (s) { map[s.post_id] = s; });
        posts.forEach(function (p) {
          p.stats = map[p.id] || { like_count: 0, fav_count: 0, liked: false, favorited: false };
        });
        return posts;
      })
      .catch(function () { return posts; });
  }

  // 点赞 / 收藏按钮条（列表卡片与详情页共用）
  function sqReactBar(p, big) {
    var s = p.stats || { like_count: 0, fav_count: 0, liked: false, favorited: false };
    var bar = el('div', 'sq-react-bar' + (big ? ' big' : ''));
    var like = el('button', 'sq-react' + (s.liked ? ' is-on' : ''), '');
    like.type = 'button';
    var likeIcon = el('span', 'sq-react-icon', s.liked ? '♥' : '♡');
    var likeTxt = el('span', 'sq-react-num', String(s.like_count || 0));
    like.appendChild(likeIcon); like.appendChild(likeTxt);
    like.title = '点赞';
    like.onclick = function (e) { e.stopPropagation(); sqToggleReact(p, 'like', like); };

    var fav = el('button', 'sq-react' + (s.favorited ? ' is-on' : ''), '');
    fav.type = 'button';
    var favIcon = el('span', 'sq-react-icon', s.favorited ? '★' : '☆');
    var favTxt = el('span', 'sq-react-num', String(s.fav_count || 0));
    fav.appendChild(favIcon); fav.appendChild(favTxt);
    fav.title = '收藏';
    fav.onclick = function (e) { e.stopPropagation(); sqToggleReact(p, 'fav', fav); };

    bar.appendChild(like); bar.appendChild(fav);
    return bar;
  }

  // 切换点赞 / 收藏：先本地乐观更新，失败回滚
  function sqToggleReact(p, kind, btn) {
    if (!p || !p.id) return;
    var s = p.stats || (p.stats = { like_count: 0, fav_count: 0, liked: false, favorited: false });
    var isLike = (kind === 'like');
    var onNow = isLike ? s.liked : s.favorited;
    var nextOn = !onNow;
    var numKey = isLike ? 'like_count' : 'fav_count';
    var iconEl = btn && btn.querySelector('.sq-react-icon');
    var numEl = btn && btn.querySelector('.sq-react-num');

    // 乐观更新
    if (isLike) s.liked = nextOn; else s.favorited = nextOn;
    s[numKey] = Math.max(0, (s[numKey] || 0) + (nextOn ? 1 : -1));
    if (btn) { if (nextOn) btn.classList.add('is-on'); else btn.classList.remove('is-on'); }
    if (iconEl) iconEl.textContent = isLike ? (nextOn ? '♥' : '♡') : (nextOn ? '★' : '☆');
    if (numEl) numEl.textContent = String(s[numKey]);

    sb.rpc(isLike ? 'forum_toggle_like' : 'forum_toggle_favorite', { p_post_id: p.id })
      .then(function (r) {
        if (r.error) throw r.error;
        var real = r.data === true;
        if (real !== nextOn) {   // 与乐观值不一致时以服务端为准
          if (isLike) s.liked = real; else s.favorited = real;
          s[numKey] = Math.max(0, (s[numKey] || 0) + (real ? 1 : -1));
          if (btn) { if (real) btn.classList.add('is-on'); else btn.classList.remove('is-on'); }
          if (iconEl) iconEl.textContent = isLike ? (real ? '♥' : '♡') : (real ? '★' : '☆');
          if (numEl) numEl.textContent = String(s[numKey]);
        }
        toast(isLike ? (real ? '已点赞' : '已取消点赞') : (real ? '已收藏' : '已取消收藏'));
      })
      .catch(function (err) {
        // 回滚
        if (isLike) s.liked = onNow; else s.favorited = onNow;
        s[numKey] = Math.max(0, (s[numKey] || 0) + (onNow ? 1 : -1));
        if (btn) { if (onNow) btn.classList.add('is-on'); else btn.classList.remove('is-on'); }
        if (iconEl) iconEl.textContent = isLike ? (onNow ? '♥' : '♡') : (onNow ? '★' : '☆');
        if (numEl) numEl.textContent = String(s[numKey]);
        var m = (err && (err.message || '')) || '';
        if (/PGRST202|does not exist|could not find the function/i.test(m)) {
          toast('点赞/收藏需先在 Supabase 执行 20260918_forum_like_fav.sql');
        } else if (/POST_NOT_FOUND/.test(m)) toast('帖子不存在或已删除');
        else toast('操作失败：' + friendlyError(err));
      });
  }
  function makePostCard(p) {
    var card = el('div', 'sq-post');
    var head = el('div', 'sq-post-head');
    var av = el('div', 'avatar sm'); setAvatar(av, { nickname: p.author && p.author.nickname, phone: p.author && p.author.phone, avatarPath: p.author && p.author.avatar_path });
    av.onclick = function (e) { e.stopPropagation(); sqPush(); openSquareProfile(p.author_id); };
    var nm = el('div', 'sq-post-author', sqName(p.author)); nm.onclick = function (e) { e.stopPropagation(); sqPush(); openSquareProfile(p.author_id); };
    var tm = el('div', 'sq-post-time', sqTime(p.created_at));
    head.appendChild(av); head.appendChild(nm); head.appendChild(tm);
    card.appendChild(head);
    if (p.title) card.appendChild(el('div', 'sq-post-title', p.title));
    if (p.body) { var b = el('div', 'sq-post-body'); b.appendChild(renderTextWithLinks(p.body)); card.appendChild(b); }
    if (p.link) { var lk = el('a', 'sq-post-link', p.link); lk.href = p.link; lk.target = '_blank'; lk.rel = 'noopener noreferrer'; lk.onclick = function (e) { e.stopPropagation(); }; card.appendChild(lk); }
    var foot = el('div', 'sq-post-foot', '');
    sb.from('forum_replies').select('*', { count: 'exact', head: true }).eq('post_id', p.id)
      .then(function (rc) { if (!rc.error) foot.textContent = rc.count + ' 条回复'; });
    card.appendChild(foot);
    // v297：点赞 / 收藏
    card.appendChild(sqReactBar(p));
    card.onclick = function () { sqPush(); openSquarePost(p.id); };
    return card;
  }

  /* ---------- 帖子详情 ---------- */
  function openSquarePost(id, skipPush) {
    if (!skipPush) sqPush();
    sq.view = 'post'; sq.postId = id; sq.replyTo = null;
    renderSquarePost(id);
  }
  function renderSquarePost(id) {
    sqSetTitle('帖子详情'); sqBackBtn(true);
    var body = $('sq-body'); if (!body) return;
    body.innerHTML = ''; body.appendChild(el('div', 'sq-empty', '加载中…'));
    loadSquarePostData(id).then(function (data) {
      body.innerHTML = '';
      if (!data.post) { body.appendChild(el('div', 'sq-empty', '帖子不存在或已删除')); return; }
      var p = data.post;
      var head = el('div', 'sq-post-head');
      var av = el('div', 'avatar'); av.style.width = '40px'; av.style.height = '40px'; av.style.fontSize = '16px';
      setAvatar(av, { nickname: p.author && p.author.nickname, phone: p.author && p.author.phone, avatarPath: p.author && p.author.avatar_path });
      av.onclick = function (e) { e.stopPropagation(); sqPush(); openSquareProfile(p.author_id); };
      var nm = el('div', 'sq-post-author', sqName(p.author)); nm.onclick = function (e) { e.stopPropagation(); sqPush(); openSquareProfile(p.author_id); };
      var tm = el('div', 'sq-post-time', sqTime(p.created_at));
      head.appendChild(av); head.appendChild(nm); head.appendChild(tm);
      body.appendChild(head);
      if (p.title) body.appendChild(el('div', 'sq-post-title', p.title));
      if (p.body) { var b = el('div', 'sq-post-body'); b.appendChild(renderTextWithLinks(p.body)); body.appendChild(b); }
      if (p.link) { var lk = el('a', 'sq-post-link', p.link); lk.href = p.link; lk.target = '_blank'; lk.rel = 'noopener noreferrer'; body.appendChild(lk); }
      if (data.media && data.media.length) { var mw = el('div', 'sq-detail-media'); sqRenderMedia(mw, data.media); body.appendChild(mw); }
      // v297：详情页点赞 / 收藏
      body.appendChild(sqReactBar(p, true));
      if (p.author_id === state.uid) {
        var acts = el('div', 'sq-detail-actions');
        var edit = el('button', 'sq-btn', '编辑'); edit.onclick = function () { openSquareCompose(p); };
        var del = el('button', 'sq-btn', '删除'); del.onclick = function () { deletePost(p.id); };
        acts.appendChild(edit); acts.appendChild(del); body.appendChild(acts);
      }
      body.appendChild(el('div', 'section-title', '回复'));
      var rlist = el('div', 'sq-reply-list');
      var roots = buildReplyTree(data.replies);
      if (!roots.length) rlist.appendChild(el('div', 'sq-empty', '还没有回复，来抢沙发'));
      roots.forEach(function (r) { rlist.appendChild(renderReplyNode(r, p.author_id, 0)); });
      body.appendChild(rlist);
      var rbox = el('div', 'sq-reply-box');
      var hint = el('div', 'sq-reply-hint'); hint.id = 'sq-reply-hint'; hint.textContent = '回复楼主';
      var ta = el('textarea'); ta.id = 'sq-reply-text'; ta.placeholder = '写下你的回复…';
      var send = el('button', 'sq-btn sq-btn-primary', '发布回复'); send.type = 'button'; send.id = 'sq-reply-send';
      send.onclick = function () { submitSquareReply(); };
      rbox.appendChild(hint); rbox.appendChild(ta); rbox.appendChild(send);
      body.appendChild(rbox);
    }).catch(function (e) {
      body.innerHTML = ''; body.appendChild(el('div', 'sq-empty', '加载失败：' + friendlyError(e)));
    });
  }
  /* ---------- v297：我的点赞 / 收藏列表（个人中心入口也可直达） ---------- */
  function openSquareReacts(kind, skipPush) {
    if (!skipPush) sqPush();
    sq.view = 'reacts'; sq.reactKind = (kind === 'fav' ? 'fav' : 'like');
    // v298：查看「我的点赞」列表时，把「被赞」红点清掉
    if (sq.reactKind === 'like') markSquareSeen('likes');
    renderSquareReacts();
  }
  function renderSquareReacts() {
    var kind = sq.reactKind === 'fav' ? 'fav' : 'like';
    sq.view = 'reacts';
    sqSetTitle(kind === 'fav' ? '我的收藏' : '我的点赞');
    sqBackBtn(true);
    var body = $('sq-body'); if (!body) return;
    body.innerHTML = ''; body.appendChild(el('div', 'sq-empty', '加载中…'));
    sb.rpc('forum_list_my_reacts', { p_kind: kind, p_limit: 50 })
      .then(function (r) {
        if (r.error) throw r.error;
        var rows = r.data || [];
        body.innerHTML = '';
        var tabs = el('div', 'sq-react-tabs');
        var t1 = el('button', 'sq-tab' + (kind === 'like' ? ' is-active' : ''), '我的点赞'); t1.type = 'button';
        t1.onclick = function () { sq.reactKind = 'like'; renderSquareReacts(); };
        var t2 = el('button', 'sq-tab' + (kind === 'fav' ? ' is-active' : ''), '我的收藏'); t2.type = 'button';
        t2.onclick = function () { sq.reactKind = 'fav'; renderSquareReacts(); };
        tabs.appendChild(t1); tabs.appendChild(t2);
        body.appendChild(tabs);
        if (!rows.length) {
          body.appendChild(el('div', 'sq-empty', kind === 'fav' ? '还没有收藏任何帖子' : '还没有点赞任何帖子'));
          return;
        }
        rows.forEach(function (row) {
          var p = {
            id: row.post_id, title: row.title, body: row.body, created_at: row.created_at,
            author_id: row.author_id,
            author: { nickname: row.author_nickname, phone: row.author_phone, avatar_path: row.author_avatar },
            stats: {
              like_count: row.like_count, fav_count: row.fav_count,
              liked: kind === 'like', favorited: kind === 'fav'
            }
          };
          var card = makePostCard(p);
          if (row.reacted_at) card.appendChild(el('div', 'sq-post-sub', (kind === 'fav' ? '收藏于 ' : '点赞于 ') + sqTime(row.reacted_at)));
          body.appendChild(card);
        });
      })
      .catch(function (e) {
        var m = (e && (e.message || '')) || '';
        body.innerHTML = '';
        if (/PGRST202|does not exist|could not find the function/i.test(m)) {
          body.appendChild(el('div', 'sq-empty', '需先在 Supabase 执行 20260918_forum_like_fav.sql'));
        } else {
          body.appendChild(el('div', 'sq-empty', '加载失败：' + friendlyError(e)));
        }
      });
  }

  // 个人设置「广场互动」入口：关闭设置 → 打开广场 → 直达对应列表
  function openMyReactsFromSettings(kind) {
    hideModal('settings-modal');
    openSquare();
    sqPush();
    openSquareReacts(kind, true);
  }

  // v298：广场入口红点（有新帖子 / 我的帖子被点赞）——只显示红点，不显示数字
  function refreshSquareDot() {
    var dot = $('square-new-dot');
    if (!dot || !state.uid) return;
    sb.rpc('forum_has_unread')
      .then(function (r) {
        if (r.error) throw r.error;
        var d = (r.data && r.data[0]) || {};
        var on = !!(d.new_posts || d.new_likes);
        dot.hidden = !on;
        if (on) dot.title = d.new_likes ? '有新帖子或新的点赞' : '广场有新帖子';
      })
      .catch(function () { /* 后端未升级：静默不显示红点 */ });
  }

  function markSquareSeen(kind) {
    sb.rpc('forum_mark_seen', { p_kind: kind || 'all' })
      .then(function () { refreshSquareDot(); })
      .catch(function () {});
  }

  // 个人设置里刷新「我点赞 / 我收藏」的数量
  function loadMyReactCounts() {
    sb.rpc('forum_my_react_counts')
      .then(function (r) {
        if (r.error) return;
        var d = (r.data && r.data[0]) || {};
        var lb = $('sq-mine-likes'), fb = $('sq-mine-favs');
        if (lb) lb.textContent = '我点赞的（' + (d.liked_count || 0) + '）';
        if (fb) fb.textContent = '我收藏的（' + (d.fav_count || 0) + '）';
      })
      .catch(function () {});
  }

  function loadSquarePostData(id) {
    return sb.from('forum_posts').select('id,author_id,title,body,link,created_at').eq('id', id).maybeSingle()
      .then(function (r) {
        if (r.error) throw r.error;
        if (!r.data) return { post: null };
        var p = r.data;
        return Promise.all([
          sb.from('profiles').select('id,nickname,phone,avatar_path').eq('id', p.author_id).maybeSingle(),
          sb.from('forum_post_media').select('id,url,media_type,sort_order').eq('post_id', id).order('sort_order'),
          sb.from('forum_replies').select('id,post_id,author_id,parent_id,body,created_at,deleted_by').eq('post_id', id).order('created_at')
        ]).then(function (res) {
          var replies = res[2].data || [];
          var authorIds = replies.map(function (x) { return x.author_id; }); authorIds.push(p.author_id);
          return sb.from('profiles').select('id,nickname,phone,avatar_path').in('id', authorIds).then(function (pr) {
            var map = {}; (pr.data || []).forEach(function (u) { map[u.id] = u; });
            p.author = map[p.author_id] || { nickname: null, phone: null };
            replies.forEach(function (x) { x.author = map[x.author_id] || { nickname: null, phone: null }; });
            return sqAttachStats([p]).then(function () {
              return { post: p, media: res[1].data || [], replies: replies };
            });
          });
        });
      });
  }
  function buildReplyTree(flat) {
    var byId = {}, roots = [];
    flat.forEach(function (r) { r._children = []; byId[r.id] = r; });
    flat.forEach(function (r) {
      if (r.parent_id && byId[r.parent_id]) byId[r.parent_id]._children.push(r);
      else roots.push(r);
    });
    function sortRec(list) {
      list.sort(function (a, b) { return new Date(a.created_at) - new Date(b.created_at); });
      list.forEach(function (x) { sortRec(x._children); });
    }
    sortRec(roots);
    return roots;
  }
  function renderReplyNode(r, postAuthorId, depth) {
    var node = el('div', 'sq-reply');
    var head = el('div', 'sq-reply-head');
    var av = el('div', 'avatar sm'); setAvatar(av, { nickname: r.author && r.author.nickname, phone: r.author && r.author.phone, avatarPath: r.author && r.author.avatar_path });
    av.onclick = function (e) { e.stopPropagation(); sqPush(); openSquareProfile(r.author_id); };
    var nm = el('div', 'sq-reply-author', sqName(r.author)); nm.onclick = function (e) { e.stopPropagation(); sqPush(); openSquareProfile(r.author_id); };
    var tm = el('div', 'sq-reply-time', sqTime(r.created_at));
    head.appendChild(av); head.appendChild(nm); head.appendChild(tm);
    node.appendChild(head);
    if (r.deleted_by && r.deleted_by.indexOf(state.uid) >= 0) {
      node.appendChild(el('div', 'sq-reply-body sq-reply-deleted', '(已删除)'));
    } else {
      var bodyEl = el('div', 'sq-reply-body'); bodyEl.appendChild(renderTextWithLinks(r.body || '')); node.appendChild(bodyEl);
      var acts = el('div', 'sq-reply-actions');
      var rep = el('span', 'sq-link-btn', '回复'); rep.onclick = function (e) { e.stopPropagation(); setReplyTo(r); }; acts.appendChild(rep);
      if (r.author_id === state.uid) {
        var del = el('span', 'sq-link-btn', '删除'); del.onclick = function (e) { e.stopPropagation(); deleteReply(r.id); }; acts.appendChild(del);
      }
      node.appendChild(acts);
    }
    if (r._children && r._children.length && depth < 3) {
      var kids = el('div', 'sq-reply-children');
      r._children.forEach(function (c) { kids.appendChild(renderReplyNode(c, postAuthorId, depth + 1)); });
      node.appendChild(kids);
    }
    return node;
  }
  function setReplyTo(r) {
    sq.replyTo = { replyId: r.id, name: sqName(r.author) };
    var hint = $('sq-reply-hint'); if (hint) hint.textContent = '回复 @' + sq.replyTo.name;
    var ta = $('sq-reply-text'); if (ta) try { ta.focus(); } catch (e) {}
  }
  function submitSquareReply() {
    var ta = $('sq-reply-text'); if (!ta) return;
    var body = ta.value.trim(); if (!body) { toast('回复不能为空'); return; }
    var btn = $('sq-reply-send'); if (btn) btn.disabled = true;
    sb.from('forum_replies').insert({ post_id: sq.postId, author_id: state.uid, parent_id: sq.replyTo ? sq.replyTo.replyId : null, body: body })
      .then(function (r) { if (r.error) throw r.error; ta.value = ''; sq.replyTo = null; renderSquarePost(sq.postId); })
      .catch(function (e) { toast(friendlyError(e)); if (btn) btn.disabled = false; });
  }
  function deleteReply(id) {
    if (!window.confirm('确定删除这条回复吗？')) return;
    sb.from('forum_replies').update({ deleted_by: [state.uid] }).eq('id', id).eq('author_id', state.uid)
      .then(function (r) { if (r.error) throw r.error; renderSquarePost(sq.postId); })
      .catch(function (e) { toast(friendlyError(e)); });
  }
  function deletePost(id) {
    if (!window.confirm('确定删除这篇帖子吗？删除后所有人不可见。')) return;
    sb.from('forum_posts').update({ deleted_by: [state.uid] }).eq('id', id).eq('author_id', state.uid)
      .then(function (r) { if (r.error) throw r.error; toast('已删除'); renderSquareHome(); })
      .catch(function (e) { toast(friendlyError(e)); });
  }

  /* ---------- 发帖 / 编辑 ---------- */
  function openSquareCompose(editPost, skipPush) {
    if (!skipPush) sqPush();
    sq.view = 'compose'; sq.composerMode = editPost ? 'edit' : 'create';
    sq.editPostId = editPost ? editPost.id : null; sq._editPostObj = editPost || null; sq.replyTo = null;
    sqSetTitle(editPost ? '编辑帖子' : '发帖'); sqBackBtn(true);
    var body = $('sq-body'); if (!body) return; body.innerHTML = '';
    var form = el('div', 'sq-form');
    var tLabel = el('label', null, '标题');
    var tInput = el('input'); tInput.type = 'text'; tInput.maxLength = 80; tInput.placeholder = '给你的帖子起个标题'; tInput.id = 'sq-title-input';
    var bLabel = el('label', null, '正文');
    var bArea = el('textarea'); bArea.id = 'sq-body-input'; bArea.placeholder = '说点什么…';
    var lLabel = el('label', null, '链接（可选）');
    var lInput = el('input'); lInput.type = 'text'; lInput.placeholder = 'https://…'; lInput.id = 'sq-link-input';
    var mLabel = el('label', null, '图片 / 视频');
    var fileBtn = el('button', 'sq-btn', '选择图片/视频'); fileBtn.type = 'button';
    var fileInput = el('input'); fileInput.type = 'file'; fileInput.accept = 'image/*,video/*'; fileInput.multiple = true; fileInput.style.display = 'none'; fileInput.id = 'sq-file-input';
    var mediaWrap = el('div', 'sq-form-media'); mediaWrap.id = 'sq-media-wrap';
    var actions = el('div', 'sq-form-actions');
    var submit = el('button', 'sq-btn sq-btn-primary', editPost ? '保存' : '发布'); submit.type = 'button'; submit.id = 'sq-submit';
    var cancel = el('button', 'sq-btn', '取消'); cancel.type = 'button';
    form.appendChild(tLabel); form.appendChild(tInput);
    form.appendChild(bLabel); form.appendChild(bArea);
    form.appendChild(lLabel); form.appendChild(lInput);
    form.appendChild(mLabel); form.appendChild(fileBtn); form.appendChild(fileInput); form.appendChild(mediaWrap);
    form.appendChild(actions); actions.appendChild(submit); actions.appendChild(cancel);
    body.appendChild(form);
    // 编辑时把已有媒体预填
    sq.media = [];
    if (editPost) {
      var mq = sb.from('forum_post_media').select('id,url,media_type').eq('post_id', editPost.id).order('sort_order');
      mq.then(function (mr) {
        if (!mr.error && mr.data) {
          sq.media = mr.data.map(function (m) { return { existing: true, path: m.url, type: m.media_type, url: null }; });
          renderSqMediaPreview();
        }
      });
      tInput.value = editPost.title || ''; bArea.value = editPost.body || ''; lInput.value = editPost.link || '';
    }
    fileBtn.onclick = function () { fileInput.click(); };
    fileInput.onchange = function () { onSqFilesPicked(fileInput); };
    renderSqMediaPreview();
    submit.onclick = function () { submitSquarePost(editPost); };
    cancel.onclick = function () { sqBack(); };
  }
  function onSqFilesPicked(input) {
    var files = input.files; if (!files || !files.length) return;
    for (var i = 0; i < files.length; i++) {
      var f = files[i];
      if (f.size > 50 * 1024 * 1024) { toast('单个文件请小于 50MB'); continue; }
      var url = URL.createObjectURL(f);
      var type = f.type.indexOf('video') === 0 ? 'video' : 'image';
      sq.media.push({ file: f, url: url, type: type });
    }
    input.value = '';
    renderSqMediaPreview();
  }
  function renderSqMediaPreview() {
    var wrap = $('sq-media-wrap'); if (!wrap) return; wrap.innerHTML = '';
    sq.media.forEach(function (m, idx) {
      var cell = el('div');
      if (m.type === 'video') {
        var v = document.createElement('video'); v.src = m.url || ''; v.controls = true; cell.appendChild(v);
      } else {
        var im = document.createElement('img'); im.alt = '预览'; cell.appendChild(im);
        if (m.url) im.src = m.url;
        else if (m.existing) signedUrl(m.path).then(function (u) { if (u) im.src = u; });
      }
      var x = el('button', 'sq-media-x', '×'); x.type = 'button';
      x.onclick = function () {
        if (m.url && m.url.indexOf('blob:') === 0) { try { URL.revokeObjectURL(m.url); } catch (e) {} }
        sq.media.splice(idx, 1); renderSqMediaPreview();
      };
      cell.appendChild(x); wrap.appendChild(cell);
    });
  }
  function uploadSqMediaList(list) {
    var paths = [];
    return Promise.all((list || []).map(function (m) {
      if (m.existing && m.path) { paths.push(m.path); return; }
      var file = m.file;
      var ext = (file.name.split('.').pop() || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '');
      var rand = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : Date.now() + '-' + Math.random().toString(36).slice(2);
      var path = state.uid + '/square/' + rand + (ext ? '.' + ext : '');
      return sb.storage.from(BUCKET).upload(path, file, { contentType: file.type || 'application/octet-stream', upsert: false })
        .then(function (r) { if (r.error) throw r.error; paths.push(path); });
    })).then(function () { return paths; });
  }
  function submitSquarePost(editPost) {
    var tInput = $('sq-title-input'), bArea = $('sq-body-input'), lInput = $('sq-link-input');
    var title = (tInput ? tInput.value : '').trim();
    var body = (bArea ? bArea.value : '').trim();
    var link = (lInput ? lInput.value : '').trim();
    if (!title && !body) { toast('标题和正文至少填一项'); return; }
    var btn = $('sq-submit'); if (btn) { btn.disabled = true; btn.textContent = '发布中…'; }
    if (editPost) {
      var newMedia = sq.media.filter(function (m) { return !m.existing; });
      uploadSqMediaList(newMedia).then(function (paths) {
        return sb.from('forum_posts').update({ title: title, body: body, link: link || null, updated_at: new Date().toISOString() })
          .eq('id', editPost.id).eq('author_id', state.uid)
          .then(function (r) {
            if (r.error) throw r.error;
            if (paths.length) {
              var rows = paths.map(function (p, idx) { return { post_id: editPost.id, url: p, media_type: newMedia[idx].type, sort_order: 100 + idx }; });
              return sb.from('forum_post_media').insert(rows);
            }
          }).then(function () { return editPost.id; });
      }).then(function (pid) { toast('已保存'); openSquarePost(pid, true); })
        .catch(function (e) { toast(friendlyError(e)); var b = $('sq-submit'); if (b) { b.disabled = false; b.textContent = '保存'; } });
    } else {
      uploadSqMediaList(sq.media).then(function (paths) {
        return sb.from('forum_posts').insert({ author_id: state.uid, title: title, body: body, link: link || null }).select('id').single()
          .then(function (r) {
            if (r.error) throw r.error;
            var pid = r.data.id;
            if (paths.length) {
              var rows = paths.map(function (p, idx) { return { post_id: pid, url: p, media_type: sq.media[idx].type, sort_order: idx }; });
              return sb.from('forum_post_media').insert(rows).then(function () { return pid; });
            }
            return pid;
          });
      }).then(function (pid) { toast('已发布'); openSquarePost(pid, true); })
        .catch(function (e) {
          toast(friendlyError(e));
          var b = $('sq-submit'); if (b) { b.disabled = false; b.textContent = '发布'; }
        });
    }
  }

  /* ---------- 个人主页 / 关注 ---------- */
  function openSquareProfile(uid, skipPush) {
    if (!skipPush) sqPush();
    sq.view = 'profile'; sq.profileId = uid;
    sqSetTitle(uid === state.uid ? '我的主页' : '用户主页'); sqBackBtn(true);
    var body = $('sq-body'); if (!body) return; body.innerHTML = ''; body.appendChild(el('div', 'sq-empty', '加载中…'));
    Promise.all([
      sqProfile(uid),
      sqCount('forum_posts', 'author_id', uid),
      sb.from('user_follows').select('*', { count: 'exact', head: true }).eq('followee_id', uid),
      sb.from('user_follows').select('*', { count: 'exact', head: true }).eq('follower_id', uid),
      sqIsFollowing(uid)
    ]).then(function (res) {
      var prof = res[0], pc = res[1], fc = res[2], ing = res[3], following = res[4];
      if (prof.error) throw prof.error;
      renderProfileBody(uid, prof.data, pc, fc.count || 0, ing.count || 0, following);
    }).catch(function (e) {
      body.innerHTML = ''; body.appendChild(el('div', 'sq-empty', '加载失败：' + friendlyError(e)));
    });
  }
  function renderProfileBody(uid, prof, postCount, followers, following, isFollowing) {
    var body = $('sq-body'); if (!body) return; body.innerHTML = '';
    var head = el('div', 'sq-profile-head');
    var av = el('div', 'avatar'); av.style.width = '56px'; av.style.height = '56px'; av.style.fontSize = '22px';
    setAvatar(av, { nickname: prof.nickname, phone: prof.phone, avatarPath: prof.avatar_path });
    var info = el('div');
    info.appendChild(el('div', 'sq-profile-name', prof.nickname || maskPhone(prof.phone) || '用户'));
    if (prof.user_number) info.appendChild(el('div', 'sq-profile-no', '编号 #' + prof.user_number));
    head.appendChild(av); head.appendChild(info);
    body.appendChild(head);
    var stats = el('div', 'sq-profile-stats');
    var s1 = el('div'); s1.innerHTML = '<b>' + postCount + '</b> 帖子'; s1.onclick = function () {};
    var s2 = el('div'); s2.innerHTML = '<b>' + followers + '</b> 粉丝'; s2.onclick = function () { sqPush(); openSquareFollowList('followers', uid); };
    var s3 = el('div'); s3.innerHTML = '<b>' + following + '</b> 关注'; s3.onclick = function () { sqPush(); openSquareFollowList('following', uid); };
    stats.appendChild(s1); stats.appendChild(s2); stats.appendChild(s3);
    body.appendChild(stats);
    if (uid !== state.uid) {
      var acts = el('div', 'sq-profile-actions');
      var add = el('button', 'sq-btn', '添加好友'); add.onclick = function () { sendRequest({ id: uid, nickname: prof.nickname, phone: prof.phone }, null); };
      var fol = el('button', 'sq-btn', isFollowing ? '已关注' : '关注');
      fol.onclick = function () { toggleFollow(uid, fol); };
      acts.appendChild(add); acts.appendChild(fol); body.appendChild(acts);
    }
    body.appendChild(el('div', 'section-title', 'TA 的帖子'));
    var list = el('div', 'sq-reply-list');
    body.appendChild(list);
    sb.from('forum_posts').select('id,author_id,title,body,link,created_at').eq('author_id', uid)
      .order('created_at', { ascending: false }).limit(50)
      .then(function (r) {
        if (r.error) { list.appendChild(el('div', 'sq-empty', '加载失败')); return; }
        var posts = r.data || [];
        if (!posts.length) { list.appendChild(el('div', 'sq-empty', '还没有发过帖子')); return; }
        posts.forEach(function (p) { p.author = prof; list.appendChild(makePostCard(p)); });
      });
  }
  function toggleFollow(target, btn) {
    if (btn) btn.disabled = true;
    sqIsFollowing(target).then(function (yes) {
      if (yes) {
        return sb.from('user_follows').delete().eq('follower_id', state.uid).eq('followee_id', target)
          .then(function (r) { if (r.error) throw r.error; toast('已取消关注'); openSquareProfile(target, true); });
      }
      return sb.from('user_follows').insert({ follower_id: state.uid, followee_id: target })
        .then(function (r) { if (r.error) throw r.error; toast('已关注'); openSquareProfile(target, true); });
    }).catch(function (e) { toast(friendlyError(e)); if (btn) btn.disabled = false; });
  }
  function openSquareFollowList(type, uid, skipPush) {
    if (!skipPush) sqPush();
    sq.view = 'followlist'; sq.followType = type; sq.profileId = uid;
    sqSetTitle(type === 'followers' ? '粉丝' : '关注'); sqBackBtn(true);
    var body = $('sq-body'); if (!body) return; body.innerHTML = ''; body.appendChild(el('div', 'sq-empty', '加载中…'));
    var q = type === 'followers'
      ? sb.from('user_follows').select('follower_id').eq('followee_id', uid)
      : sb.from('user_follows').select('followee_id').eq('follower_id', uid);
    q.then(function (r) {
      if (r.error) throw r.error;
      var ids = (r.data || []).map(function (x) { return x.follower_id || x.followee_id; });
      if (!ids.length) { body.innerHTML = ''; body.appendChild(el('div', 'sq-empty', type === 'followers' ? '还没有粉丝' : '还没有关注任何人')); return; }
      return sb.from('profiles').select('id,nickname,phone,avatar_path').in('id', ids).then(function (pr) {
        if (pr.error) throw pr.error; body.innerHTML = '';
        if (!pr.data || !pr.data.length) { body.appendChild(el('div', 'sq-empty', '还没有关注任何人')); return; }
        pr.data.forEach(function (u) { body.appendChild(makeUserRow(u)); });
      });
    }).catch(function (e) { body.innerHTML = ''; body.appendChild(el('div', 'sq-empty', '加载失败：' + friendlyError(e))); });
  }
  function makeUserRow(u) {
    var row = el('div', 'sq-user-row');
    var av = el('div', 'avatar sm'); setAvatar(av, { nickname: u.nickname, phone: u.phone, avatarPath: u.avatar_path });
    var nm = el('div', null, u.nickname || maskPhone(u.phone) || '用户');
    row.appendChild(av); row.appendChild(nm);
    row.onclick = function () { sqPush(); openSquareProfile(u.id); };
    return row;
  }

  /* ---------- 广场内搜索（v282）：模糊搜帖子 / 用户 ---------- */
  var sqSearchTimer = null;

  // 过滤 PostgREST or / ilike 语法里的危险字符：
  // 逗号会把 `a,b` 拆成两个条件，括号会破坏 or 表达式，星号 / 反斜杠 / 引号同理
  function sqSafeKw(kw) {
    return String(kw || '').replace(/[,()*\\%"']/g, ' ').replace(/\s+/g, ' ').trim();
  }
  function sqMarkTab(tab) {
    var tp = $('sq-tab-post'), tu = $('sq-tab-user');
    if (tp) tp.className = 'sq-tab' + (tab === 'post' ? ' is-active' : '');
    if (tu) tu.className = 'sq-tab' + (tab === 'user' ? ' is-active' : '');
  }
  function resetSquareSearch() {
    sq.query = ''; sq.searchTab = 'post';
    if (sqSearchTimer) { clearTimeout(sqSearchTimer); sqSearchTimer = null; }
    var inp = $('sq-search-input'); if (inp) inp.value = '';
    var clr = $('sq-search-clear'); if (clr) clr.hidden = true;
    var tabs = $('sq-search-tabs'); if (tabs) tabs.hidden = true;
    sqMarkTab('post');
  }
  function onSqSearchInput() {
    var inp = $('sq-search-input'); if (!inp) return;
    var raw = inp.value.trim();
    var clr = $('sq-search-clear'); if (clr) clr.hidden = !raw;
    if (sqSearchTimer) { clearTimeout(sqSearchTimer); sqSearchTimer = null; }
    if (!raw) { if (sq.view === 'search') sqBack(); return; }
    sqSearchTimer = setTimeout(function () {
      sqSearchTimer = null;
      renderSquareSearch(raw, sq.searchTab);
    }, 350);
  }
  function clearSquareSearch() {
    var inp = $('sq-search-input'); if (inp) inp.value = '';
    var clr = $('sq-search-clear'); if (clr) clr.hidden = true;
    if (sqSearchTimer) { clearTimeout(sqSearchTimer); sqSearchTimer = null; }
    if (sq.view === 'search') sqBack();
  }
  function sqSetSearchTab(tab) {
    sq.searchTab = tab; sqMarkTab(tab);
    var inp = $('sq-search-input');
    var kw = inp ? inp.value.trim() : '';
    if (kw) renderSquareSearch(kw, tab);
  }
  function renderSquareSearch(kw, tab) {
    if (sq.view !== 'search') sqPush();
    sq.view = 'search'; sq.query = kw; sq.searchTab = tab || 'post';
    sqSetTitle('搜索结果'); sqBackBtn(true);
    var tabs = $('sq-search-tabs'); if (tabs) tabs.hidden = false;
    sqMarkTab(sq.searchTab);
    var body = $('sq-body'); if (!body) return;
    body.innerHTML = ''; body.appendChild(el('div', 'sq-empty', '搜索中…'));
    var safe = sqSafeKw(kw);
    if (!safe) {
      body.innerHTML = '';
      body.appendChild(el('div', 'sq-empty', '请输入有效关键词'));
      return;
    }
    var task = sq.searchTab === 'user' ? squareSearchUsers(safe) : squareSearchPosts(safe);
    task.then(function (list) {
      body.innerHTML = '';
      body.appendChild(el('div', 'sq-result-count', sq.searchTab === 'user'
        ? '找到 ' + list.length + ' 位用户' : '找到 ' + list.length + ' 篇帖子'));
      if (!list.length) {
        body.appendChild(el('div', 'sq-empty', sq.searchTab === 'user' ? '没有匹配的用户' : '没有匹配的帖子'));
        return;
      }
      list.forEach(function (it) {
        body.appendChild(sq.searchTab === 'user' ? makeUserRow(it) : makePostCard(it));
      });
    }).catch(function (e) {
      body.innerHTML = '';
      body.appendChild(el('div', 'sq-empty', '搜索失败：' + friendlyError(e)));
    });
  }
  function squareSearchPosts(kw) {
    var pat = 'title.ilike.%' + kw + '%,body.ilike.%' + kw + '%';
    return sb.from('forum_posts').select('id,author_id,title,body,link,created_at')
      .or(pat).order('created_at', { ascending: false }).limit(50)
      .then(function (r) {
        if (r.error) throw r.error;
        var posts = r.data || [];
        var ids = posts.map(function (p) { return p.author_id; });
        if (!ids.length) return posts;
        return sb.from('profiles').select('id,nickname,phone,avatar_path').in('id', ids)
          .then(function (pr) {
            if (pr.error) throw pr.error;
            var map = {}; (pr.data || []).forEach(function (u) { map[u.id] = u; });
            posts.forEach(function (p) { p.author = map[p.author_id]; });
            return posts;
          });
      });
  }
  function squareSearchUsers(kw) {
    var parts = ['nickname.ilike.%' + kw + '%'];
    if (/^\d+$/.test(kw)) parts.push('user_number.eq.' + kw);
    return sb.from('profiles').select('id,nickname,phone,avatar_path,user_number')
      .or(parts.join(','))
      .order('nickname', { ascending: true }).limit(50)
      .then(function (r) { if (r.error) throw r.error; return r.data || []; });
  }

  function initSquareBindings() {
    var entry = $('square-entry-btn'); if (entry) entry.onclick = function () { openSquare(); };
    var back = $('sq-back'); if (back) back.onclick = function () { sqBack(); };
    var mine = $('sq-my-profile'); if (mine) mine.onclick = function () { sqPush(); openSquareProfile(state.uid); };
    var compose = $('sq-compose-btn'); if (compose) compose.onclick = function () { openSquareCompose(null); };
    // v297：我的点赞 / 收藏
    var reacts = $('sq-my-reacts'); if (reacts) reacts.onclick = function () { sqPush(); openSquareReacts(sq.reactKind || 'like', true); };
    var mLikes = $('sq-mine-likes'); if (mLikes) mLikes.onclick = function () { openMyReactsFromSettings('like'); };
    var mFavs = $('sq-mine-favs'); if (mFavs) mFavs.onclick = function () { openMyReactsFromSettings('fav'); };
    var modal = $('square-modal'); if (modal) modal.addEventListener('click', function (e) { if (e.target === modal) closeSquare(); });
    // v282：广场内搜索
    var sInp = $('sq-search-input'); if (sInp) sInp.oninput = onSqSearchInput;
    var sClr = $('sq-search-clear'); if (sClr) sClr.onclick = function () { clearSquareSearch(); };
    var tPost = $('sq-tab-post'); if (tPost) tPost.onclick = function () { sqSetSearchTab('post'); };
    var tUser = $('sq-tab-user'); if (tUser) tUser.onclick = function () { sqSetSearchTab('user'); };
    // v283：手机端全屏时没有可点的遮罩，必须有显式关闭按钮
    var sqClose = $('sq-close'); if (sqClose) sqClose.onclick = function () { closeSquare(); };
    // v284：事件委托兜底（关闭操作幂等，重复执行无副作用）
    // 即使直连绑定因时序 / 旧缓存失效，点 ✕ 或点遮罩依然能关掉面板。
    document.addEventListener('click', function (e) {
      var m = $('square-modal');
      if (m && e.target === m) { closeSquare(); return; }
      var t = e.target;
      while (t && t !== document) {
        if (t.id === 'sq-close') { closeSquare(); return; }
        t = t.parentNode;
      }
    });
  }
  // v283：#square-modal 的 HTML 位于本脚本之后，必须等 DOM 就绪再绑定，
  // 否则 $() 全为 null，所有按钮与关闭方式都会失效。
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initSquareBindings);
  } else {
    initSquareBindings();
  }

  // ============================================================
  //  v293：开发者 / 次级开发者免密进入「管理后台」（与 GM 后台同一面板）
  //    · 能力与 GM 后台完全相同，仅两处例外（后端强制 + 前端隐藏入口）：
  //      ① 不可查看聊天记录（gm_get_*_messages 改用 gm_check_admin，仅站长）
  //      ② 不可授予 / 撤销「开发者」「次级开发者」称号（gm_grant/revoke_title 内保护）
  //    · 若后端 SQL 未执行（gm2_role 缺失），自动回退到管理员口令验证。
  // ============================================================
  var sgmPending = false;    // 口令弹窗当前是否为「管理后台」回退流程服务
  var sgmPwd = '';           // 回退口令（仅内存）

  function sgmOn(id, ev, fn) { var e = $(id); if (e) e.addEventListener(ev, fn); }

  // 口令弹窗提交分发：按入口决定进入哪个后台
  function onGmPwdSubmit() {
    if (sgmPending) sgmTryAuth();
    else gmTryAuth();
  }

  function openSgmEntry() {
    sb.rpc('gm2_role')
      .then(function (r) {
        if (r.error) throw r.error;
        if (!r.data) throw new Error('GM_FORBIDDEN');
        state.gm2Role = r.data;          // 'admin' | 'dev' | 'subdev'
        gmPwd = '';                      // 免密码：gm_check 对空口令放行
        sgmPending = false;
        closeSettings();
        openGmPanel();
      })
      .catch(function () {
        // SQL 未执行等情况：回退到口令验证
        sgmPending = true;
        $('gm-pwd-input').value = '';
        $('gm-pwd-error').hidden = true;
        var btn = $('gm-pwd-confirm');
        if (btn) { btn.disabled = false; btn.textContent = '进入'; }
        showModal('gm-pwd-modal');
        try { $('gm-pwd-input').focus(); } catch (e) {}
      });
  }

  function sgmTryAuth() {
    var pwd = ($('gm-pwd-input').value || '').trim();
    var err = $('gm-pwd-error');
    var btn = $('gm-pwd-confirm');
    function resetBtn() { if (btn) { btn.disabled = false; btn.textContent = '进入'; } }
    err.hidden = true;
    if (!pwd) { err.textContent = '请输入口令'; err.hidden = false; return; }
    btn.disabled = true; btn.textContent = '验证中…';
    sb.rpc('gm2_auth', { p_pwd: pwd })
      .then(function (r) {
        if (r.error) throw r.error;
        state.gm2Role = r.data || 'subdev';
        gmPwd = pwd;
        sgmPending = false;
        hideModal('gm-pwd-modal');
        closeSettings();
        openGmPanel();
      })
      .catch(function (e) {
        var m = (e && (e.message || '')) || '';
        if (/GM_AUTH_FAIL/.test(m)) err.textContent = '口令错误，无法进入';
        else if (/GM_FORBIDDEN/.test(m)) err.textContent = '当前账号无权进入管理后台';
        else err.textContent = '验证失败：' + friendlyError(e);
        err.hidden = false;
      })
      .then(resetBtn, resetBtn);
  }

  function initSgmBindings() {
    sgmOn('sgm-open-btn', 'click', openSgmEntry);
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initSgmBindings);
  } else {
    initSgmBindings();
  }
})();
