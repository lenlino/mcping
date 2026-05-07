var net = require("net");
var dgram = require("dgram");
var http = require("http");
var https = require("https");

var PING_SECRET = process.env.PING_SECRET || "";
var PORT = process.env.PORT || 3939;

function encodeVarInt(value) {
  var bytes = [];
  var v = value >>> 0;
  do {
    var b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    bytes.push(b);
  } while (v !== 0);
  return Buffer.from(bytes);
}

function decodeVarInt(buf, offset) {
  var result = 0, shift = 0;
  while (offset < buf.length) {
    var b = buf[offset++];
    result |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) return [offset, result];
    shift += 7;
    if (shift >= 32) break;
  }
  return [offset, result];
}

function makePacket() {
  var parts = Array.prototype.slice.call(arguments);
  var body = Buffer.concat(parts);
  return Buffer.concat([encodeVarInt(body.length), body]);
}

function isPrivate(host) {
  return /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|0\.|localhost$)/i.test(host);
}

var OFFLINE = { online: false, players: null, max: null, motd: null, version: null, icon: null };

function pingJava(host, port, timeout) {
  timeout = timeout || 5000;
  if (isPrivate(host)) return Promise.resolve(OFFLINE);
  return new Promise(function (resolve) {
    var socket = new net.Socket();
    var resolved = false;
    function done(r) { if (!resolved) { resolved = true; socket.destroy(); resolve(r); } }

    socket.setTimeout(timeout);
    socket.on("timeout", function () { done(OFFLINE); });
    socket.on("error", function () { done(OFFLINE); });
    socket.on("close", function () { done(OFFLINE); });

    socket.connect(port, host, function () {
      var hostBuf = Buffer.from(host, "utf8");
      var handshake = makePacket(
        encodeVarInt(0x00), encodeVarInt(763),
        encodeVarInt(hostBuf.length), hostBuf,
        Buffer.from([port >> 8, port & 0xff]),
        encodeVarInt(1)
      );
      socket.write(Buffer.concat([handshake, makePacket(encodeVarInt(0x00))]));
    });

    var data = Buffer.alloc(0);
    socket.on("data", function (chunk) {
      data = Buffer.concat([data, chunk]);
      try {
        var offset = 0;
        var r1 = decodeVarInt(data, offset);
        offset = r1[0];
        var pktLen = r1[1];
        if (data.length < offset + pktLen) return;
        var r2 = decodeVarInt(data, offset);
        offset = r2[0];
        var r3 = decodeVarInt(data, offset);
        offset = r3[0];
        var jsonLen = r3[1];
        if (data.length < offset + jsonLen) return;
        var parsed = JSON.parse(data.slice(offset, offset + jsonLen).toString("utf8"));
        var p = parsed.players || {};
        var v = parsed.version || {};
        var desc = parsed.description;
        done({
          online: true,
          players: p.online != null ? p.online : null,
          max: p.max != null ? p.max : null,
          motd: typeof desc === "string" ? desc : (desc && desc.text ? desc.text : null),
          version: v.name || null,
          icon: parsed.favicon || null,
        });
      } catch (e) {}
    });
  });
}

function pingBedrock(host, port, timeout) {
  timeout = timeout || 5000;
  if (isPrivate(host)) return Promise.resolve(OFFLINE);
  return new Promise(function (resolve) {
    var socket = dgram.createSocket("udp4");
    var resolved = false;
    function done(r) { if (!resolved) { resolved = true; socket.close(); resolve(r); } }
    var timer = setTimeout(function () { done(OFFLINE); }, timeout);
    socket.on("error", function () { clearTimeout(timer); done(OFFLINE); });

    var magic = Buffer.from("00ffff00fefefefefdfdfdfd12345678", "hex");
    var ping = Buffer.alloc(25);
    ping[0] = 0x01;
    var now = Date.now();
    ping.writeUInt32BE(Math.floor(now / 0x100000000), 1);
    ping.writeUInt32BE(now >>> 0, 5);
    magic.copy(ping, 9);
    socket.send(ping, port, host);

    socket.on("message", function (msg) {
      clearTimeout(timer);
      try {
        if (msg[0] !== 0x1c || msg.length < 35) return done(OFFLINE);
        var strLen = msg.readUInt16BE(33);
        var parts = msg.slice(35, 35 + strLen).toString("utf8").split(";");
        done({
          online: true,
          players: parts[4] ? parseInt(parts[4]) : null,
          max: parts[5] ? parseInt(parts[5]) : null,
          motd: parts[1] || null,
          version: parts[3] || null,
          icon: null,
        });
      } catch (e) { done(OFFLINE); }
    });
  });
}

function checkRedirects(targetUrl, maxRedirects, timeout) {
  maxRedirects = maxRedirects || 10;
  timeout = timeout || 5000;
  var chain = [];
  return new Promise(function (resolve) {
    function step(currentUrl, count) {
      var u;
      try { u = new URL(currentUrl); } catch (e) { return resolve({ ok: false, error: "invalid_url", chain: chain }); }
      if (u.protocol !== "http:" && u.protocol !== "https:") return resolve({ ok: false, error: "unsupported_protocol", chain: chain });
      if (isPrivate(u.hostname)) return resolve({ ok: false, error: "private_host", chain: chain });

      var lib = u.protocol === "https:" ? https : http;
      var req = lib.request({
        method: "HEAD",
        hostname: u.hostname,
        port: u.port || (u.protocol === "https:" ? 443 : 80),
        path: u.pathname + u.search,
        headers: { "User-Agent": "mcping-redirect-checker/1.0" },
        timeout: timeout,
      }, function (res) {
        chain.push({ url: currentUrl, status: res.statusCode, location: res.headers.location || null });
        res.resume();
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          if (count >= maxRedirects) return resolve({ ok: false, error: "too_many_redirects", chain: chain });
          var next;
          try { next = new URL(res.headers.location, currentUrl).toString(); } catch (e) { return resolve({ ok: false, error: "invalid_redirect", chain: chain }); }
          step(next, count + 1);
        } else {
          resolve({ ok: true, finalUrl: currentUrl, status: res.statusCode, redirects: chain.length - 1, chain: chain });
        }
      });
      req.on("timeout", function () { req.destroy(); resolve({ ok: false, error: "timeout", chain: chain }); });
      req.on("error", function () { resolve({ ok: false, error: "request_failed", chain: chain }); });
      req.end();
    }
    step(targetUrl, 0);
  });
}

var server = http.createServer(function (req, res) {
  if (req.headers.authorization !== "Bearer " + PING_SECRET) {
    res.writeHead(401);
    return res.end("Unauthorized");
  }

  var url = require("url").parse(req.url, true);

  if (url.pathname === "/redirect") {
    var target = url.query.url;
    if (!target) { res.writeHead(400); return res.end("Bad Request"); }
    return checkRedirects(target).then(function (result) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(result));
    });
  }

  var edition = url.query.edition;
  var host = url.query.host;
  var port = parseInt(url.query.port || (edition === "bedrock" ? "19132" : "25565"));

  if (!edition || !host || (edition !== "java" && edition !== "bedrock")) {
    res.writeHead(400);
    return res.end("Bad Request");
  }

  var p = edition === "java" ? pingJava(host, port) : pingBedrock(host, port);
  p.then(function (result) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(result));
  });
});

server.listen(PORT, function () { console.log("mcping listening on :" + PORT); });
