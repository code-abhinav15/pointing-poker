(function () {
  "use strict";

  var POINTS = ["0", "½", "1", "2", "3", "5", "8", "13", "20", "?"];
  var CHARSET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no ambiguous chars

  // STUN alone only helps two browsers discover each other's public address -
  // it doesn't work through symmetric NATs or many corporate/mobile firewalls,
  // which is exactly the "works on one network, fails across different
  // networks" symptom. A TURN server relays traffic when a direct path isn't
  // possible. This uses the Open Relay Project's free public TURN service
  // (openrelayproject.org) with its published demo credentials.
  var ICE_SERVERS = [
    {urls: "stun:openrelay.metered.ca:80"},
    {urls: "turn:openrelay.metered.ca:80", username: "openrelayproject", credential: "openrelayproject"},
    {urls: "turn:openrelay.metered.ca:443", username: "openrelayproject", credential: "openrelayproject"},
    {urls: "turn:openrelay.metered.ca:443?transport=tcp", username: "openrelayproject", credential: "openrelayproject"}
  ];
  var PEER_OPTIONS = { config: { iceServers: ICE_SERVERS } };

  // Safety net: PeerJS constructs `new RTCPeerConnection(config)` deep inside
  // its own negotiator without a try/catch. If the browser rejects the ICE
  // server list - most commonly because a privacy/VPN/ad-block extension
  // intercepts and rewrites WebRTC's config before it reaches the browser's
  // own validation - it surfaces as an uncaught SyntaxError rather than
  // going through peer.on("error"). Catch it here so the app fails with a
  // clear message instead of silently dying.
  window.addEventListener("error", function (e) {
    var msg = (e && e.message) || "";
    if (msg.indexOf ("RTCPeerConnection") === -1 && msg.indexQf("ICE server") === -1) return;
    hideConnectingSafe();
    showFatalIceError();
  });

  function hideConnectingSafe() {
    var overlay = document.getElementById("Connecting...");
    if (overlay) overlay.classList.add("hidden");
  }

  function showFatalIceError() {
    if (document.getElementById("fatal-ice-banner")) return;
    var div = document.createElement("div");
    div.id = "fatal-ice-banner";
    div.className = "banner";
    div.textContent = "Your browser blocked the connection setup. This is almost always a privacy/VPN/ad-blocker browser extension rewriting WebRTC settings!"
    document.body.insertBefore(div, document.body.firstChild);
  }

  function genSessionId() {
    var s = "";
    for (var i = 0; i < 6; i++) { s += CHARSET[Math.floor(Math.random() * CHARSET.length)]; }
    return s;
  }
  function genPeerId() {
    return "u" + Math.random().toString(36).slice(2, 10);
  }

  // Numeric rank of a point value along the estimation scale, used to sort
  // tied values and to pick the "max" when breaking a tie. "?" has no
  // real size, so it's ranked lowest — it should never be auto-selected
  // as the winner of a tie against an actual number.
  function pointRank(v) {
    if (v === "½") return 0.5;
    var n = Number(v);
    if (!isNaN(n)) return n;
    return -Infinity;
  }

  // "3, 5 and 8" instead of "3,5,8" or "3 / 5 / 8"
  function formatList(items) {
    if (items.length <= 1) return items.join("");
    if (items.length === 2) return items.join(" and ");
    return items.slice(0, -1).join(", ") + " and " + items[items.length - 1];
  }

  // ---------- App state ----------
  var isHost = false;
  var myId = null;
  var myName = "";
  var sessionId = "";
  var peer = null;
  var hostConn = null;       // participant -> host connection
  var connections = {};      // host: peerId -> connection
  var seatNodes = {};        // participant id -> { seat, cardFlip, cardFront, cardBack, nameTag }
  var wasRevealed = false;   // tracks reveal transitions so the celebration fires once

  var state = {
    storyName: "New story",
    storyDescription: "",
    revealed: false,
    participants: {} // id -> { name, vote }
  };

  // ---------- DOM refs ----------
  var el = {
    landing: document.getElementById("landing"),
    session: document.getElementById("session"),
    banner: document.getElementById("banner"),
    connecting: document.getElementById("connecting"),
    connectingText: document.getElementById("connecting-text"),

    tabStart: document.getElementById("tab-start"),
    tabJoin: document.getElementById("tab-join"),
    formStart: document.getElementById("form-start"),
    formJoin: document.getElementById("form-join"),
    startName: document.getElementById("start-name"),
    joinName: document.getElementById("join-name"),
    joinCode: document.getElementById("join-code"),
    startError: document.getElementById("start-error"),
    joinError: document.getElementById("join-error"),
    joinSubmit: document.getElementById("join-submit"),

    sessionIdDisplay: document.getElementById("session-id-display"),
    copyIdBtn: document.getElementById("copy-id-btn"),
    copyLinkBtn: document.getElementById("copy-link-btn"),
    revealBtn: document.getElementById("reveal-btn"),
    newroundBtn: document.getElementById("newround-btn"),
    leaveBtn: document.getElementById("leave-btn"),

    tableOval: document.getElementById("table-oval"),
    tableCenter: document.getElementById("table-center"),
    storyName: document.getElementById("story-name"),
    storyDesc: document.getElementById("story-desc"),
    revealResult: document.getElementById("reveal-result"),
    consensusBadge: document.getElementById("consensus-badge"),
    avgValue: document.getElementById("avg-value"),
    tieNote: document.getElementById("tie-note"),

    hand: document.getElementById("hand")
  };

  // ---------- Tabs ----------
  el.tabStart.addEventListener("click", function () { switchTab("start"); });
  el.tabJoin.addEventListener("click", function () { switchTab("join"); });

  function switchTab(which) {
    var startActive = which === "start";
    el.tabStart.classList.toggle("active", startActive);
    el.tabJoin.classList.toggle("active", !startActive);
    el.tabStart.setAttribute("aria-selected", startActive);
    el.tabJoin.setAttribute("aria-selected", !startActive);
    el.formStart.classList.toggle("hidden", !startActive);
    el.formJoin.classList.toggle("hidden", startActive);
  }

  // ---------- Pre-fill from URL ----------
  (function initFromUrl() {
    var params = new URLSearchParams(window.location.search);
    var sid = params.get("session");
    if (sid) {
      el.joinCode.value = sid.toUpperCase();
      switchTab("join");
    }
  })();

  function showConnecting(text) {
    el.connectingText.textContent = text;
    el.connecting.classList.remove("hidden");
  }
  function hideConnecting() {
    el.connecting.classList.add("hidden");
  }

  // ---------- Start session ----------
  el.formStart.addEventListener("submit", function (e) {
    e.preventDefault();
    var name = el.startName.value.trim();
    if (!name) return;
    el.startError.textContent = "";
    showConnecting("Shuffling the deck…");
    startSession(name);
  });

  function startSession(name) {
    myName = name;
    isHost = true;
    myId = "host";
    sessionId = genSessionId();
    var fullPeerId = "ppoker-" + sessionId;

    peer = new Peer(fullPeerId, PEER_OPTIONS);

    peer.on("open", function () {
      state.participants[myId] = { name: myName, vote: null };
      hideConnecting();
      showSessionScreen();
      updateUrl();
      renderAll();
    });

    // The connection to the signaling broker (not the peer-to-peer link
    // itself) can drop on flaky networks even while the tab stays open.
    // Without reconnecting, the session still *looks* active to the host
    // but is invisible to anyone trying to join.
    peer.on ("disconnected", function() {
      console.warn("Lost connection to the signaling server - reconnecting...");
      if (!peer.destroyed) peer.reconnect();
    });

    peer.on("connection", function (conn) {
      connections[conn.peer] = conn;
      conn.on("data", function (data) { handleHostMessage(conn, data); });
      conn.on("close", function () {
        delete connections[conn.peer];
        delete state.participants[conn.peer];
        broadcastState();
        renderAll();
      });
    });

    peer.on("error", function (err) {
      console.error(err);
      if (err.type === "unavailable-id") {
        peer.destroy();
        startSession(name);
      } else {
        hideConnecting();
        el.startError.textContent = "Couldn't start session (" + err.type + "). Please try again.";
      }
    });
  }

  function handleHostMessage(conn, data) {
    if (!data || !data.type) return;
    if (data.type === "join") {
      state.participants[conn.peer] = { name: data.name, vote: null };
      broadcastState();
      renderAll();
    } else if (data.type === "vote") {
      if (state.participants[conn.peer]) {
        state.participants[conn.peer].vote = data.value;
        broadcastState();
        renderAll();
      }
    }
  }

  function broadcastState() {
    var payload = { type: "state", state: state };
    Object.keys(connections).forEach(function (id) {
      try { connections[id].send(payload); } catch (e) { }
    });
  }

  // ---------- Join session ----------
  el.formJoin.addEventListener("submit", function (e) {
    e.preventDefault();
    var name = el.joinName.value.trim();
    var code = el.joinCode.value.trim().toUpperCase();
    if (!name || !code) return;
    el.joinError.textContent = "";
    el.joinSubmit.disabled = true;
    showConnecting("Dealing you in…");
    joinSession(name, code);
  });

  function joinSession(name, code) {
    myName = name;
    isHost = false;
    sessionId = code;
    myId = genPeerId();

    var retriedUnavailable = false;

    peer = new Peer(myId, PEER_OPTIONS);

    peer.on("disconnected", function() {
      console.warn("Lost connection to the signaling server - reconnecting...");
      if (!peer.destroyed) peer.reconnect();
    });


    peer.on("open", function () {
      attemptConnectToHost();
    });

    function attemptConnectToHost() {
      var conn;
      try {
        conn = peer.connect("ppoker-" + sessionId, { reliable: true });
      } catch (e) {
        console.error(e);
        hideConnecting();
        showFatalIceError();
        resetJoinButton();
        return;
      }
      hostConn = conn;

      var connectTimeout = setTimeout(function () {
        hideConnecting();
        el.joinError.textContent = "Couldn't reach that session. Check the ID or try a different network if this keeps happening.";
        resetJoinButton();
        try { conn.close(); } catch (e) { }
      }, 8000);

      conn.on("open", function () {
        clearTimeout(connectTimeout);
        conn.send({ type: "join", name: myName });
        hideConnecting();
        showSessionScreen();
        updateUrl();
      });

      conn.on("data", function (data) {
        if (data && data.type === "state") {
          state = data.state;
          renderAll();
        }
      });

      conn.on("close", function () {
        showBanner("The host ended this session.");
        disableVoting();
      });

      conn.on("error", function (err) {
        clearTimeout(connectTimeout);
        console.error(err);
        hideConnecting();
        el.joinError.textContent = "Couldn't reach that session. Check the ID or try a different network if this keeps happening.";
        resetJoinButton();
      });
    }

    peer.on("error", function (err) {
      console.error(err);
      // The host's signaling connection can be mid-reconnect for a moment
      // (see the "disconnected" handler above) - retry once before telling
      // the person the session doesn't exist.
      if (err.type === "peer-unavailable" && !retriedUnavailable){
        retriedUnavailable = true;
        showConnecting("Reconnecting...");
        setTimeout (attemptConnectToHost, 1200); 
        return;
      }
      hideConnecting();
      if (err.type === "peer-unavailable") {
        el.joinError.textContent = "No session found with that ID. Double-check the code with the host.";
      } else {
        el.joinError.textContent =
          "Connection error (" + err.type + "). This can happen on restrictive networks - try again, or switch networks.";
      }
      resetJoinButton();
    });
  }

  function resetJoinButton() {
    el.joinSubmit.disabled = false;
  }

  // ---------- Shared UI wiring ----------
  el.copyIdBtn.addEventListener("click", function () {
    copyText(sessionId, el.copyIdBtn, "✓");
  });
  el.copyLinkBtn.addEventListener("click", function () {
    var link = window.location.origin + window.location.pathname + "?session=" + sessionId;
    copyText(link, el.copyLinkBtn, "Link copied");
  });

  function copyText(text, btn, successLabel) {
    var original = btn.textContent;
    function done() {
      btn.textContent = successLabel || "Copied";
      setTimeout(function () { btn.textContent = original; }, 1400);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(function () { fallbackCopy(text); done(); });
    } else {
      fallbackCopy(text); done();
    }
  }
  function fallbackCopy(text) {
    var ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); } catch (e) { }
    document.body.removeChild(ta);
  }

  el.leaveBtn.addEventListener("click", function () {
    window.location.href = window.location.origin + window.location.pathname;
  });

  el.revealBtn.addEventListener("click", function () {
    if (!isHost) return;
    state.revealed = true;
    broadcastState();
    renderAll();
  });

  el.newroundBtn.addEventListener("click", function () {
    if (!isHost) return;
    state.revealed = false;
    Object.keys(state.participants).forEach(function (id) {
      state.participants[id].vote = null;
    });
    broadcastState();
    renderAll();
  });

  el.storyName.addEventListener("input", function () {
    if (!isHost) return;
    state.storyName = el.storyName.value;
    broadcastState();
  });
  el.storyDesc.addEventListener("input", function () {
    if (!isHost) return;
    state.storyDescription = el.storyDesc.value;
    broadcastState();
  });

  function updateUrl() {
    var url = window.location.pathname + "?session=" + sessionId;
    window.history.replaceState({}, "", url);
  }

  function showSessionScreen() {
    el.landing.classList.add("hidden");
    el.session.classList.remove("hidden");
    el.sessionIdDisplay.textContent = sessionId;
    el.storyName.disabled = !isHost;
    el.storyDesc.disabled = !isHost;
    el.storyName.placeholder = isHost ? "Story name" : "Waiting for host…";
    el.revealBtn.classList.toggle("hidden", !isHost);
    el.newroundBtn.classList.toggle("hidden", !isHost);
    buildHand();
  }

  function showBanner(msg) {
    el.banner.textContent = msg;
    el.banner.classList.remove("hidden");
  }

  function disableVoting() {
    Array.prototype.forEach.call(el.hand.querySelectorAll(".point-card"), function (btn) {
        btn.disabled = true;
    });
    el.revealBtn.disabled = true;
    el.newroundBtn.disabled = true;
  }

  // ---------- Hand of point cards (fanned) ----------
  function buildHand() {
    el.hand.innerHTML = "";
    var n = POINTS.length;
    var maxAngle = 13; // degrees at the outer edges
    POINTS.forEach(function (val, i) {
      var btn = document.createElement("button");
      btn.className = "point-card";
      btn.type = "button";
      btn.textContent = val;
      btn.setAttribute("data-value", val);

      var t = (i - (n - 1) / 2) / ((n - 1) / 2); // -1..1
      var angle = t * maxAngle;
      var lift = Math.abs(t) * 9;
      btn.style.setProperty("--r", angle.toFixed(1) + "deg");
      btn.style.setProperty("--y", lift.toFixed(1) + "px");

      btn.addEventListener("click", function () { castVote(val); });
      el.hand.appendChild(btn);
    });
  }

  function castVote(val) {
    if (state.revealed) return;
    if (isHost) {
      state.participants[myId].vote = val;
      broadcastState();
      renderAll();
    } else if (hostConn) {
      hostConn.send({ type: "vote", value: val });
    }
  }

  // ---------- Rendering ----------
  function renderAll() {
    renderStoryCard();
    renderHandSelection();
    renderSeats();
    renderControls();
  }

  function renderStoryCard() {
    if (document.activeElement !== el.storyName) {
      el.storyName.value = state.storyName || "";
    }
    if (document.activeElement !== el.storyDesc) {
      el.storyDesc.value = state.storyDescription || "";
    }
    autosize(el.storyName);
    autosize(el.storyDesc);

    var ids = Object.keys(state.participants);

    if (state.revealed) {
      // Tally raw votes and surface whichever point value got the most
      // votes, instead of averaging them numerically (points like "?" and
      // "½" aren't meaningful to average, and a numeric mean isn't what a
      // team actually agrees to size a story at).
      var tally = {};
      ids.forEach(function (id) {
        var v = state.participants[id].vote;
        if (v != null) {
          tally[v] = (tally[v] || 0) + 1;
        }
      });

      var topValues = [];
      var topCount = 0;
      Object.keys(tally).forEach(function (v) {
        if (tally[v] > topCount) {
          topCount = tally[v];
          topValues = [v];
        } else if (tally[v] === topCount) {
          topValues.push(v);
        }
      });

      // Order tied values low-to-high on the estimation scale (not
      // alphabetically) so the note and the chosen value make sense.
      topValues.sort(function (a, b) { return pointRank(a) - pointRank(b); });

      if (topValues.length > 1) {
        var chosen = topValues[topValues.length - 1]; // highest-ranked of the tie
        el.avgValue.textContent = chosen;
        el.avgValue.classList.add("is-tie");
        el.tieNote.textContent = "There's a tie between " + formatList(topValues) + " — going with " + chosen + ".";
        el.tieNote.classList.remove("hidden");
      } else {
        el.avgValue.textContent = topValues.length ? topValues[0] : "—";
        el.avgValue.classList.remove("is-tie");
        el.tieNote.classList.add("hidden");
      }
      el.revealResult.classList.remove("hidden");

      // Consensus: everyone present has voted, and every vote matches.
      var allVoted = ids.length >= 2 && ids.every(function (id) { return state.participants[id].vote != null; });
      var distinctVotes = {};
      ids.forEach(function (id) { distinctVotes[state.participants[id].vote] = true; });
      var isConsensus = allVoted && Object.keys(distinctVotes).length === 1;

      if (isConsensus) {
        el.consensusBadge.textContent = "🎉 Consensus on " + state.participants[ids[0]].vote + "!";
        el.consensusBadge.classList.remove("hidden");
      } else {
        el.consensusBadge.classList.add("hidden");
      }

      // Fire the celebration once, exactly when a round flips into a
      // unanimous reveal — not on every re-render of the same state.
      if (isConsensus && !wasRevealed) {
        celebrate();
      }
    } else {
      el.revealResult.classList.add("hidden");
      el.consensusBadge.classList.add("hidden");
      el.tieNote.classList.add("hidden");
    }

    wasRevealed = !!state.revealed;
  }

  // ---------- Celebration ----------
  function celebrate() {
    var container = document.createElement("div");
    container.className = "confetti-layer";
    document.body.appendChild(container);

    var colors = ["#C9A227", "#E4C55E", "#F5EFE0", "#1C6349", "#9FC2AC"];
    var suits = ["♠", "♥", "♦", "♣"];
    var pieceCount = 56;

    for (var i = 0; i < pieceCount; i++) {
      var piece = document.createElement("span");
      piece.className = "confetti-piece";

      if (Math.random() < 0.35) {
        piece.textContent = suits[Math.floor(Math.random() * suits.length)];
        piece.style.color = Math.random() < 0.5 ? "#C9A227" : "#F5EFE0";
        piece.style.fontSize = (14 + Math.random() * 10).toFixed(0) + "px";
      } else {
        piece.style.background = colors[Math.floor(Math.random() * colors.length)];
        piece.style.width = (6 + Math.random() * 6).toFixed(0) + "px";
        piece.style.height = (10 + Math.random() * 8).toFixed(0) + "px";
        piece.style.borderRadius = "2px";
      }

      piece.style.left = (Math.random() * 100).toFixed(1) + "vw";
      piece.style.animationDelay = (Math.random() * 0.4).toFixed(2) + "s";
      piece.style.animationDuration = (2 + Math.random() * 1.3).toFixed(2) + "s";
      piece.style.setProperty("--rot", (Math.random() * 720 - 360).toFixed(0) + "deg");
      piece.style.setProperty("--drift", (Math.random() * 160 - 80).toFixed(0) + "px");

      container.appendChild(piece);
    }

    setTimeout(function () {
      container.remove();
    }, 3800);
  }

  function autosize(textarea) {
    textarea.style.height = "auto";
    textarea.style.height = textarea.scrollHeight + "px";
  }

  function renderHandSelection() {
    var mine = state.participants[myId];
    var myVote = mine ? mine.vote : null;
    Array.prototype.forEach.call(el.hand.querySelectorAll(".point-card"), function (btn) {
      var v = btn.getAttribute("data-value");
      btn.classList.toggle("selected", v === myVote);
      btn.disabled = !!state.revealed;
    });
  }

  function renderControls() {
    if (!isHost) return;
    var ids = Object.keys(state.participants);
    var anyVotes = ids.some(function (id) { return state.participants[id].vote != null; });
    el.revealBtn.disabled = state.revealed || !anyVotes;
  }

  function createSeatNode(id) {
    var seat = document.createElement("div");
    seat.className = "seat";

    var flip = document.createElement("div");
    flip.className = "mini-card-flip";

    var inner = document.createElement("div");
    inner.className = "mini-card-inner";

    var front = document.createElement("div");
    front.className = "mini-card-face front empty";

    var back = document.createElement("div");
    back.className = "mini-card-face back";

    inner.appendChild(front);
    inner.appendChild(back);
    flip.appendChild(inner);

    var nameTag = document.createElement("div");
    nameTag.className = "seat-name";

    seat.appendChild(flip);
    seat.appendChild(nameTag);

    var record = { seat: seat, flip: flip, front: front, back: back, nameTag: nameTag };
    seatNodes[id] = record;
    return record;
  }

  function renderSeats() {
    var ids = Object.keys(state.participants);
    var isMobile = window.matchMedia("(max-width: 640px)").matches;
    el.tableOval.classList.toggle("list-mode", isMobile);

    // remove nodes for participants who left
    Object.keys(seatNodes).forEach(function (id) {
      if (ids.indexOf(id) === -1) {
        seatNodes[id].seat.remove();
        delete seatNodes[id];
      }
    });

    var flow = el.tableOval.querySelector(".seats-flow");
    if (isMobile && !flow) {
      flow = document.createElement("div");
      flow.className = "seats-flow";
      el.tableOval.appendChild(flow);
    } else if (!isMobile && flow) {
      // move any seats back out before removing the flow wrapper
      flow.remove();
    }

    ids.forEach(function (id, i) {
      var p = state.participants[id];
      var rec = seatNodes[id] || createSeatNode(id);

      rec.seat.classList.toggle("is-you", id === myId);

      var hasVoted = p.vote != null;
      rec.flip.classList.toggle("flipped", !!(state.revealed && hasVoted));

      rec.front.classList.toggle("empty", !hasVoted);
      rec.back.textContent = hasVoted ? p.vote : "";

      rec.nameTag.textContent = p.name + (id === myId ? " (you)" : "");

      if (isMobile) {
        rec.seat.style.left = "";
        rec.seat.style.top = "";
        flow.appendChild(rec.seat);
      } else {
        var angle = (2 * Math.PI * i / Math.max(ids.length, 1)) - Math.PI / 2;
        var rx = 44, ry = 40;
        var x = 50 + rx * Math.cos(angle);
        var y = 50 + ry * Math.sin(angle);
        rec.seat.style.left = x + "%";
        rec.seat.style.top = y + "%";
        el.tableOval.appendChild(rec.seat);
      }
    });
  }

  window.addEventListener("resize", function () {
    if (!el.session.classList.contains("hidden")) renderSeats();
  });
  
})();
