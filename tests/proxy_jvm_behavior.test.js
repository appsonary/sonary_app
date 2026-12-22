// tests/proxy_jvm_behavior.test.js
// Teste de COMPORTAMENTO real executando o Kotlin compilado (SonaryStreamProxyServer) na JVM
// contra um servidor HTTP upstream falso em 127.0.0.1, comparando byte a byte.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const withStreamHeadCacheProxy = require('../plugins/withStreamHeadCacheProxy');

function findNewestJar(rootDir, prefix) {
  if (!fs.existsSync(rootDir)) return null;
  const found = [];
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (
        ent.isFile() &&
        ent.name.startsWith(prefix) &&
        ent.name.endsWith('.jar') &&
        !ent.name.includes('-sources') &&
        !ent.name.includes('-javadoc') &&
        !ent.name.includes('-jdk')
      ) {
        found.push(full);
      }
    }
  }
  if (found.length === 0) return null;
  found.sort((a, b) => path.basename(b).localeCompare(path.basename(a), undefined, { numeric: true }));
  return found[0];
}

function resolveJvmToolchain() {
  const javaCheck = spawnSync('java', ['-version'], { encoding: 'utf8' });
  const javacCheck = spawnSync('javac', ['-version'], { encoding: 'utf8' });
  if (javaCheck.status !== 0 || javacCheck.status !== 0) {
    return null;
  }
  const gradleCache = path.join(os.homedir(), '.gradle', 'caches', 'modules-2', 'files-2.1');
  const kotlinCompiler = findNewestJar(
    path.join(gradleCache, 'org.jetbrains.kotlin', 'kotlin-compiler-embeddable'),
    'kotlin-compiler-embeddable-'
  );
  const kotlinStdlib = findNewestJar(
    path.join(gradleCache, 'org.jetbrains.kotlin', 'kotlin-stdlib'),
    'kotlin-stdlib-'
  );
  const coroutines = findNewestJar(
    path.join(gradleCache, 'org.jetbrains.kotlinx', 'kotlinx-coroutines-core-jvm'),
    'kotlinx-coroutines-core-jvm-'
  );
  const orgJson = findNewestJar(
    path.join(gradleCache, 'org.json', 'json'),
    'json-'
  );
  const trove4j = findNewestJar(
    path.join(gradleCache, 'org.jetbrains.intellij.deps', 'trove4j'),
    'trove4j-'
  );
  const kotlinReflect = findNewestJar(
    path.join(gradleCache, 'org.jetbrains.kotlin', 'kotlin-reflect'),
    'kotlin-reflect-'
  );
  const kotlinScriptRuntime = findNewestJar(
    path.join(gradleCache, 'org.jetbrains.kotlin', 'kotlin-script-runtime'),
    'kotlin-script-runtime-'
  );
  const kotlinDaemon = findNewestJar(
    path.join(gradleCache, 'org.jetbrains.kotlin', 'kotlin-daemon-embeddable'),
    'kotlin-daemon-embeddable-'
  );
  const jbAnnotations = findNewestJar(
    path.join(gradleCache, 'org.jetbrains', 'annotations'),
    'annotations-'
  );
  if (!kotlinCompiler || !kotlinStdlib || !coroutines || !orgJson || !trove4j || !jbAnnotations) {
    return null;
  }
  return {
    kotlinCompiler,
    kotlinStdlib,
    coroutines,
    orgJson,
    compilerExtras: [trove4j, kotlinReflect, kotlinScriptRuntime, kotlinDaemon, jbAnnotations].filter(Boolean),
  };
}

const CONTEXT_STUB_JAVA = `package android.content;

import java.io.File;

public class Context {
  private final File cacheDir;
  public Context(File cacheDir) {
    this.cacheDir = cacheDir;
  }
  public Context getApplicationContext() {
    return this;
  }
  public File getCacheDir() {
    return cacheDir;
  }
}
`;

const HARNESS_JAVA = `import android.content.Context;
import com.sonarypro.app.streamproxy.SonaryHeadCacheStore;
import com.sonarypro.app.streamproxy.SonaryStreamProxyServer;
import kotlin.Pair;
import kotlin.Unit;
import kotlin.jvm.functions.Function2;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

public class ProxyJvmHarness {
  private static final int TOTAL_LEN = 300_000;
  private static final int HEAD_LEN = SonaryHeadCacheStore.HEAD_CHUNK_SIZE; // 163_840
  private static final Pattern RANGE_RE = Pattern.compile("^bytes=(\\\\d+)-(\\\\d*)$", Pattern.CASE_INSENSITIVE);

  interface UpstreamHandler {
    void handle(Socket sock, String path, long rangeStart, Long rangeEnd) throws Exception;
  }

  static class FakeUpstream implements AutoCloseable {
    final ServerSocket server;
    final int port;
    volatile UpstreamHandler handler;
    final Thread loop;

    FakeUpstream(UpstreamHandler handler) throws IOException {
      this.handler = handler;
      this.server = new ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"));
      this.port = server.getLocalPort();
      this.loop = new Thread(() -> {
        while (!server.isClosed()) {
          try {
            Socket client = server.accept();
            new Thread(() -> {
              try {
                BufferedInputStream in = new BufferedInputStream(client.getInputStream());
                String reqLine = readLine(in);
                if (reqLine == null) {
                  client.close();
                  return;
                }
                String[] parts = reqLine.split(" ");
                String reqPath = parts.length > 1 ? parts[1] : "/";
                long rangeStart = 0;
                Long rangeEnd = null;
                while (true) {
                  String line = readLine(in);
                  if (line == null || line.isEmpty()) break;
                  int idx = line.indexOf(':');
                  if (idx > 0 && line.substring(0, idx).trim().equalsIgnoreCase("Range")) {
                    Matcher m = RANGE_RE.matcher(line.substring(idx + 1).trim());
                    if (m.matches()) {
                      rangeStart = Long.parseLong(m.group(1));
                      if (!m.group(2).isEmpty()) rangeEnd = Long.parseLong(m.group(2));
                    }
                  }
                }
                this.handler.handle(client, reqPath, rangeStart, rangeEnd);
              } catch (Throwable ignored) {
                try { client.close(); } catch (Throwable ignored2) {}
              }
            }).start();
          } catch (IOException e) {
            break;
          }
        }
      });
      this.loop.setDaemon(true);
      this.loop.start();
    }

    String url(String path) {
      return "http://127.0.0.1:" + port + path;
    }

    @Override
    public void close() throws IOException {
      server.close();
    }
  }

  static class HttpResult {
    int status;
    Map<String, String> headers = new HashMap<>();
    byte[] body;
  }

  static byte[] buildDeterministicAudio(int len) {
    byte[] data = new byte[len];
    // Valid MP4 ftyp header
    data[0] = 0; data[1] = 0; data[2] = 0; data[3] = 0x18;
    data[4] = 'f'; data[5] = 't'; data[6] = 'y'; data[7] = 'p';
    data[8] = 'M'; data[9] = '4'; data[10] = 'A'; data[11] = ' ';
    for (int i = 12; i < len; i += 4) {
      int block = i / 4;
      if (i < len) data[i] = (byte) ((block >>> 16) & 0xFF);
      if (i + 1 < len) data[i + 1] = (byte) ((block >>> 8) & 0xFF);
      if (i + 2 < len) data[i + 2] = (byte) (block & 0xFF);
      if (i + 3 < len) data[i + 3] = (byte) ((block * 31 + 7) & 0xFF);
    }
    return data;
  }

  static String readLine(InputStream in) throws IOException {
    ByteArrayOutputStream baos = new ByteArrayOutputStream();
    int b;
    boolean any = false;
    while ((b = in.read()) != -1) {
      any = true;
      if (b == '\\n') {
        byte[] arr = baos.toByteArray();
        int n = arr.length;
        if (n > 0 && arr[n - 1] == '\\r') n--;
        return new String(arr, 0, n, StandardCharsets.US_ASCII);
      }
      baos.write(b);
    }
    return any ? baos.toString(StandardCharsets.US_ASCII) : null;
  }

  static HttpResult fetchProxy(int port, String token, String videoId, String rangeHeader) throws IOException {
    try (Socket sock = new Socket("127.0.0.1", port)) {
      sock.setSoTimeout(25_000);
      OutputStream out = sock.getOutputStream();
      StringBuilder req = new StringBuilder();
      req.append("GET /stream/").append(videoId).append("?token=").append(token).append(" HTTP/1.1\\r\\n");
      req.append("Host: 127.0.0.1:").append(port).append("\\r\\n");
      if (rangeHeader != null) {
        req.append("Range: ").append(rangeHeader).append("\\r\\n");
      }
      req.append("Connection: close\\r\\n\\r\\n");
      out.write(req.toString().getBytes(StandardCharsets.US_ASCII));
      out.flush();

      BufferedInputStream in = new BufferedInputStream(sock.getInputStream());
      HttpResult res = new HttpResult();
      String statusLine = readLine(in);
      if (statusLine == null) throw new IOException("Empty HTTP response");
      String[] sp = statusLine.split(" ");
      res.status = Integer.parseInt(sp[1]);
      while (true) {
        String h = readLine(in);
        if (h == null || h.isEmpty()) break;
        int idx = h.indexOf(':');
        if (idx > 0) {
          res.headers.put(h.substring(0, idx).trim().toLowerCase(), h.substring(idx + 1).trim());
        }
      }
      ByteArrayOutputStream body = new ByteArrayOutputStream();
      byte[] buf = new byte[16384];
      int n;
      while ((n = in.read(buf)) != -1) {
        body.write(buf, 0, n);
      }
      res.body = body.toByteArray();
      return res;
    }
  }

  static void sendPartialAndRst(Socket sock, byte[] payload, long start, long end, int sendBytes) throws Exception {
    long total = payload.length;
    long contentLen = end - start + 1;
    OutputStream out = sock.getOutputStream();
    String hdr = "HTTP/1.1 206 Partial Content\\r\\n"
        + "Content-Type: audio/mp4\\r\\n"
        + "Content-Range: bytes " + start + "-" + end + "/" + total + "\\r\\n"
        + "Content-Length: " + contentLen + "\\r\\n"
        + "Connection: close\\r\\n\\r\\n";
    out.write(hdr.getBytes(StandardCharsets.US_ASCII));
    out.write(payload, (int) start, sendBytes);
    out.flush();
    // Garante que o proxy leia os bytes enviados antes do TCP RST chegar
    Thread.sleep(60);
    // Force TCP RST
    sock.setSoLinger(true, 0);
    sock.close();
  }

  static void sendPartialClean(Socket sock, byte[] payload, long start, long end, int sendBytes) throws Exception {
    long total = payload.length;
    long contentLen = end - start + 1;
    OutputStream out = sock.getOutputStream();
    String hdr = "HTTP/1.1 206 Partial Content\\r\\n"
        + "Content-Type: audio/mp4\\r\\n"
        + "Content-Range: bytes " + start + "-" + end + "/" + total + "\\r\\n"
        + "Content-Length: " + contentLen + "\\r\\n"
        + "Connection: close\\r\\n\\r\\n";
    out.write(hdr.getBytes(StandardCharsets.US_ASCII));
    out.write(payload, (int) start, sendBytes);
    out.flush();
    sock.close();
  }

  static void assertBytesEqual(String scenario, byte[] expected, byte[] actual) {
    if (expected.length != actual.length) {
      throw new AssertionError(scenario + ": expected " + expected.length + " bytes, got " + actual.length);
    }
    for (int i = 0; i < expected.length; i++) {
      if (expected[i] != actual[i]) {
        throw new AssertionError(scenario + ": byte mismatch at offset " + i
            + " (expected " + (expected[i] & 0xFF) + ", got " + (actual[i] & 0xFF) + ")");
      }
    }
  }

  public static void main(String[] args) throws Exception {
    String scenario = args[0];
    File cacheRoot = new File(args[1]);
    cacheRoot.mkdirs();
    byte[] payload = buildDeterministicAudio(TOTAL_LEN);
    SonaryHeadCacheStore store = new SonaryHeadCacheStore(new Context(cacheRoot));

    if ("rst_mid_stream_direct".equals(scenario)) {
      AtomicInteger reqCount = new AtomicInteger(0);
      try (FakeUpstream upstream = new FakeUpstream((sock, p, start, end) -> {
        int n = reqCount.incrementAndGet();
        long effEnd = end != null ? end : TOTAL_LEN - 1;
        if (n == 1) {
          sendPartialAndRst(sock, payload, start, effEnd, 100_000);
        } else {
          sendPartialClean(sock, payload, start, effEnd, (int) (effEnd - start + 1));
        }
      })) {
        SonaryStreamProxyServer server = new SonaryStreamProxyServer(store, null);
        Pair<Integer, String> started = server.start();
        try {
          server.provideTailStream("vid_rst_direct", upstream.url("/a"), null, TOTAL_LEN);
          HttpResult res = fetchProxy(started.getFirst(), started.getSecond(), "vid_rst_direct", null);
          assertBytesEqual(scenario, payload, res.body);
          if (reqCount.get() < 2) throw new AssertionError("Expected retry after RST");
        } finally {
          server.stop();
        }
      }
      System.out.println("PASS:" + scenario);
      return;
    }

    if ("rst_mid_stream_multiple_after_head".equals(scenario)) {
      store.put("vid_rst_multi", Arrays.copyOf(payload, HEAD_LEN), HEAD_LEN, TOTAL_LEN, "audio/mp4");
      AtomicInteger reqCount = new AtomicInteger(0);
      List<Long> seenStarts = Collections.synchronizedList(new ArrayList<>());
      try (FakeUpstream upstream = new FakeUpstream((sock, p, start, end) -> {
        seenStarts.add(start);
        int n = reqCount.incrementAndGet();
        long effEnd = end != null ? end : TOTAL_LEN - 1;
        if (n == 1) {
          sendPartialAndRst(sock, payload, start, effEnd, 40_000);
        } else if (n == 2) {
          sendPartialAndRst(sock, payload, start, effEnd, 30_000);
        } else if (n == 3) {
          sendPartialAndRst(sock, payload, start, effEnd, 25_000);
        } else {
          sendPartialClean(sock, payload, start, effEnd, (int) (effEnd - start + 1));
        }
      })) {
        SonaryStreamProxyServer server = new SonaryStreamProxyServer(store, null);
        Pair<Integer, String> started = server.start();
        try {
          server.provideTailStream("vid_rst_multi", upstream.url("/m"), null, TOTAL_LEN);
          HttpResult res = fetchProxy(started.getFirst(), started.getSecond(), "vid_rst_multi", null);
          assertBytesEqual(scenario, payload, res.body);
          List<Long> expectedStarts = Arrays.asList((long) HEAD_LEN, (long) HEAD_LEN + 40_000, (long) HEAD_LEN + 70_000, (long) HEAD_LEN + 95_000);
          if (!expectedStarts.equals(seenStarts)) {
            throw new AssertionError("Expected starts " + expectedStarts + ", got " + seenStarts);
          }
        } finally {
          server.stop();
        }
      }
      System.out.println("PASS:" + scenario);
      return;
    }

    if ("premature_fin_continuation".equals(scenario)) {
      store.put("vid_fin", Arrays.copyOf(payload, HEAD_LEN), HEAD_LEN, TOTAL_LEN, "audio/mp4");
      AtomicInteger reqCount = new AtomicInteger(0);
      try (FakeUpstream upstream = new FakeUpstream((sock, p, start, end) -> {
        int n = reqCount.incrementAndGet();
        long effEnd = end != null ? end : TOTAL_LEN - 1;
        if (n == 1) {
          sendPartialClean(sock, payload, start, effEnd, 50_000);
        } else {
          sendPartialClean(sock, payload, start, effEnd, (int) (effEnd - start + 1));
        }
      })) {
        SonaryStreamProxyServer server = new SonaryStreamProxyServer(store, null);
        Pair<Integer, String> started = server.start();
        try {
          server.provideTailStream("vid_fin", upstream.url("/f"), null, TOTAL_LEN);
          HttpResult res = fetchProxy(started.getFirst(), started.getSecond(), "vid_fin", null);
          assertBytesEqual(scenario, payload, res.body);
        } finally {
          server.stop();
        }
      }
      System.out.println("PASS:" + scenario);
      return;
    }

    if ("upstream_read_timeout_recovery".equals(scenario)) {
      store.put("vid_timeout", Arrays.copyOf(payload, HEAD_LEN), HEAD_LEN, TOTAL_LEN, "audio/mp4");
      AtomicInteger reqCount = new AtomicInteger(0);
      try (FakeUpstream upstream = new FakeUpstream((sock, p, start, end) -> {
        int n = reqCount.incrementAndGet();
        long effEnd = end != null ? end : TOTAL_LEN - 1;
        if (n == 1) {
          OutputStream out = sock.getOutputStream();
          String hdr = "HTTP/1.1 206 Partial Content\\r\\n"
              + "Content-Type: audio/mp4\\r\\n"
              + "Content-Range: bytes " + start + "-" + effEnd + "/" + TOTAL_LEN + "\\r\\n"
              + "Content-Length: " + (effEnd - start + 1) + "\\r\\n"
              + "Connection: close\\r\\n\\r\\n";
          out.write(hdr.getBytes(StandardCharsets.US_ASCII));
          out.write(payload, (int) start, 20_000);
          out.flush();
          // Hang until proxy's READ_TIMEOUT fires
          try { Thread.sleep(20_000); } catch (InterruptedException ignored) {}
          sock.close();
        } else {
          sendPartialClean(sock, payload, start, effEnd, (int) (effEnd - start + 1));
        }
      })) {
        SonaryStreamProxyServer server = new SonaryStreamProxyServer(store, null);
        Pair<Integer, String> started = server.start();
        try {
          server.provideTailStream("vid_timeout", upstream.url("/t"), null, TOTAL_LEN);
          HttpResult res = fetchProxy(started.getFirst(), started.getSecond(), "vid_timeout", null);
          assertBytesEqual(scenario, payload, res.body);
          if (reqCount.get() < 2) throw new AssertionError("Expected retry after read timeout");
        } finally {
          server.stop();
        }
      }
      System.out.println("PASS:" + scenario);
      return;
    }

    if ("http_403_followed_by_fresh_url".equals(scenario)) {
      store.put("vid_403", Arrays.copyOf(payload, HEAD_LEN), HEAD_LEN, TOTAL_LEN, "audio/mp4");
      List<String> needEvents = new CopyOnWriteArrayList<>();
      final SonaryStreamProxyServer[] serverRef = new SonaryStreamProxyServer[1];
      try (FakeUpstream upstream = new FakeUpstream((sock, p, start, end) -> {
        long effEnd = end != null ? end : TOTAL_LEN - 1;
        if ("/old".equals(p)) {
          OutputStream out = sock.getOutputStream();
          out.write("HTTP/1.1 403 Forbidden\\r\\nContent-Length: 0\\r\\nConnection: close\\r\\n\\r\\n".getBytes(StandardCharsets.US_ASCII));
          out.flush();
          sock.close();
        } else {
          sendPartialClean(sock, payload, start, effEnd, (int) (effEnd - start + 1));
        }
      })) {
        Function2<String, Boolean, Unit> cb = (vid, force) -> {
          needEvents.add(vid + ":" + force);
          new Thread(() -> serverRef[0].provideTailStream(vid, upstream.url("/fresh"), null, TOTAL_LEN)).start();
          return Unit.INSTANCE;
        };
        SonaryStreamProxyServer server = new SonaryStreamProxyServer(store, cb);
        serverRef[0] = server;
        Pair<Integer, String> started = server.start();
        try {
          server.provideTailStream("vid_403", upstream.url("/old"), null, TOTAL_LEN);
          HttpResult res = fetchProxy(started.getFirst(), started.getSecond(), "vid_403", null);
          assertBytesEqual(scenario, payload, res.body);
          if (!needEvents.contains("vid_403:true")) {
            throw new AssertionError("Expected forceRefresh=true event, got " + needEvents);
          }
        } finally {
          server.stop();
        }
      }
      System.out.println("PASS:" + scenario);
      return;
    }

    if ("resume_200_instead_of_206_never_stitches".equals(scenario)) {
      store.put("vid_200", Arrays.copyOf(payload, HEAD_LEN), HEAD_LEN, TOTAL_LEN, "audio/mp4");
      try (FakeUpstream upstream = new FakeUpstream((sock, p, start, end) -> {
        OutputStream out = sock.getOutputStream();
        String hdr = "HTTP/1.1 200 OK\\r\\nContent-Type: audio/mp4\\r\\nContent-Length: " + TOTAL_LEN + "\\r\\nConnection: close\\r\\n\\r\\n";
        out.write(hdr.getBytes(StandardCharsets.US_ASCII));
        out.write(payload);
        out.flush();
        sock.close();
      })) {
        SonaryStreamProxyServer server = new SonaryStreamProxyServer(store, null);
        Pair<Integer, String> started = server.start();
        try {
          server.provideTailStream("vid_200", upstream.url("/full"), null, TOTAL_LEN);
          HttpResult res = fetchProxy(started.getFirst(), started.getSecond(), "vid_200", null);
          // Deve parar no fim do head (163840) sem emendar o 200 inteiro
          assertBytesEqual(scenario, Arrays.copyOf(payload, HEAD_LEN), res.body);
        } finally {
          server.stop();
        }
      }
      System.out.println("PASS:" + scenario);
      return;
    }

    if ("tail_failure_after_head".equals(scenario)) {
      store.put("vid_tail_fail", Arrays.copyOf(payload, HEAD_LEN), HEAD_LEN, TOTAL_LEN, "audio/mp4");
      SonaryStreamProxyServer server = new SonaryStreamProxyServer(store, null);
      Pair<Integer, String> started = server.start();
      try {
        server.failTailStream("vid_tail_fail", "Network unavailable");
        HttpResult res = fetchProxy(started.getFirst(), started.getSecond(), "vid_tail_fail", null);
        assertBytesEqual(scenario, Arrays.copyOf(payload, HEAD_LEN), res.body);
      } finally {
        server.stop();
      }
      System.out.println("PASS:" + scenario);
      return;
    }

    if ("client_disconnected_stops_retries_and_refresh".equals(scenario)) {
      store.put("vid_client_dc", Arrays.copyOf(payload, HEAD_LEN), HEAD_LEN, TOTAL_LEN, "audio/mp4");
      AtomicInteger refreshCalls = new AtomicInteger(0);
      CountDownLatch upstreamHit = new CountDownLatch(1);
      try (FakeUpstream upstream = new FakeUpstream((sock, p, start, end) -> {
        upstreamHit.countDown();
        // Espera o cliente desconectar antes de devolver 403
        try { Thread.sleep(250); } catch (InterruptedException ignored) {}
        OutputStream out = sock.getOutputStream();
        out.write("HTTP/1.1 403 Forbidden\\r\\nContent-Length: 0\\r\\nConnection: close\\r\\n\\r\\n".getBytes(StandardCharsets.US_ASCII));
        out.flush();
        sock.close();
      })) {
        Function2<String, Boolean, Unit> cb = (vid, force) -> {
          refreshCalls.incrementAndGet();
          return Unit.INSTANCE;
        };
        SonaryStreamProxyServer server = new SonaryStreamProxyServer(store, cb);
        Pair<Integer, String> started = server.start();
        try {
          server.provideTailStream("vid_client_dc", upstream.url("/dc"), null, TOTAL_LEN);
          try (Socket client = new Socket("127.0.0.1", started.getFirst())) {
            OutputStream out = client.getOutputStream();
            String req = "GET /stream/vid_client_dc?token=" + started.getSecond() + " HTTP/1.1\\r\\nHost: 127.0.0.1\\r\\nConnection: close\\r\\n\\r\\n";
            out.write(req.getBytes(StandardCharsets.US_ASCII));
            out.flush();
            // Lê um pedaço do head e fecha o socket (simula ExoPlayer abandonando/pulando faixa)
            InputStream in = client.getInputStream();
            byte[] buf = new byte[4096];
            in.read(buf);
            upstreamHit.await(3, TimeUnit.SECONDS);
          }
          Thread.sleep(600);
          if (refreshCalls.get() > 0) {
            throw new AssertionError("Proxy pediu refresh de URL após cliente já desconectado: " + refreshCalls.get());
          }
        } finally {
          server.stop();
        }
      }
      System.out.println("PASS:" + scenario);
      return;
    }

    if ("never_exceeds_content_length".equals(scenario)) {
      store.put("vid_cap", Arrays.copyOf(payload, HEAD_LEN), HEAD_LEN, TOTAL_LEN, "audio/mp4");
      byte[] oversizedTail = new byte[200_000];
      System.arraycopy(payload, HEAD_LEN, oversizedTail, 0, TOTAL_LEN - HEAD_LEN);
      try (FakeUpstream upstream = new FakeUpstream((sock, p, start, end) -> {
        OutputStream out = sock.getOutputStream();
        String hdr = "HTTP/1.1 206 Partial Content\\r\\n"
            + "Content-Type: audio/mp4\\r\\n"
            + "Content-Range: bytes " + start + "-" + (TOTAL_LEN - 1) + "/" + TOTAL_LEN + "\\r\\n"
            + "Content-Length: " + oversizedTail.length + "\\r\\n"
            + "Connection: close\\r\\n\\r\\n";
        out.write(hdr.getBytes(StandardCharsets.US_ASCII));
        out.write(oversizedTail);
        out.flush();
        sock.close();
      })) {
        SonaryStreamProxyServer server = new SonaryStreamProxyServer(store, null);
        Pair<Integer, String> started = server.start();
        try {
          server.provideTailStream("vid_cap", upstream.url("/cap"), null, TOTAL_LEN);
          HttpResult res = fetchProxy(started.getFirst(), started.getSecond(), "vid_cap", null);
          assertBytesEqual(scenario, payload, res.body);
        } finally {
          server.stop();
        }
      }
      System.out.println("PASS:" + scenario);
      return;
    }

    throw new IllegalArgumentException("Unknown scenario: " + scenario);
  }
}
`;

const toolchain = resolveJvmToolchain();
let compiledDir = null;
let classpath = null;

function ensureCompiled() {
  if (compiledDir) return { compiledDir, classpath };
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sonary-proxy-jvm-'));
  const projDir = path.join(tmpDir, 'proj');
  fs.mkdirSync(path.join(projDir, 'android', 'app', 'src', 'main'), { recursive: true });
  withStreamHeadCacheProxy.applyStreamHeadCacheProxyPatches(projDir);

  const ktDir = path.join(
    projDir,
    'android',
    'app',
    'src',
    'main',
    'java',
    'com',
    'sonarypro',
    'app',
    'streamproxy'
  );
  const stubDir = path.join(tmpDir, 'stubs', 'android', 'content');
  fs.mkdirSync(stubDir, { recursive: true });
  const stubFile = path.join(stubDir, 'Context.java');
  fs.writeFileSync(stubFile, CONTEXT_STUB_JAVA, 'utf8');

  const classesDir = path.join(tmpDir, 'classes');
  fs.mkdirSync(classesDir, { recursive: true });

  // 1. Compile Context stub
  const stubRes = spawnSync('javac', ['-d', classesDir, stubFile], { encoding: 'utf8' });
  if (stubRes.status !== 0) {
    throw new Error(`Falha ao compilar Context stub:\n${stubRes.stderr}`);
  }

  // 2. Compile real SonaryHeadCacheStore.kt + SonaryStreamProxyServer.kt via Kotlin compiler
  const cpSep = process.platform === 'win32' ? ';' : ':';
  const ktCp = [classesDir, toolchain.kotlinStdlib, toolchain.coroutines, toolchain.orgJson].join(cpSep);
  const ktRes = spawnSync(
    'java',
    [
      '-cp',
      [toolchain.kotlinCompiler, toolchain.kotlinStdlib, ...toolchain.compilerExtras].join(cpSep),
      'org.jetbrains.kotlin.cli.jvm.K2JVMCompiler',
      '-no-stdlib',
      '-classpath',
      ktCp,
      '-d',
      classesDir,
      path.join(ktDir, 'SonaryHeadCacheStore.kt'),
      path.join(ktDir, 'SonaryStreamProxyServer.kt'),
    ],
    { encoding: 'utf8', timeout: 60_000 }
  );
  if (ktRes.status !== 0) {
    throw new Error(`Falha ao compilar Kotlin do proxy:\n${ktRes.stdout}\n${ktRes.stderr}`);
  }

  // 3. Compile Java behavioral harness
  const harnessFile = path.join(tmpDir, 'ProxyJvmHarness.java');
  fs.writeFileSync(harnessFile, HARNESS_JAVA, 'utf8');
  const harnessRes = spawnSync('javac', ['-cp', ktCp, '-d', classesDir, harnessFile], {
    encoding: 'utf8',
  });
  if (harnessRes.status !== 0) {
    throw new Error(`Falha ao compilar ProxyJvmHarness.java:\n${harnessRes.stderr}`);
  }

  compiledDir = tmpDir;
  classpath = ktCp;
  return { compiledDir, classpath };
}

function runJvmScenario(scenario) {
  const { compiledDir: root, classpath: cp } = ensureCompiled();
  const cacheDir = path.join(root, `cache_${scenario}_${Date.now()}`);
  const res = spawnSync('java', ['-cp', cp, 'ProxyJvmHarness', scenario, cacheDir], {
    encoding: 'utf8',
    timeout: 40_000,
  });
  if (res.status !== 0) {
    throw new Error(
      `Cenário JVM "${scenario}" falhou (exit ${res.status}):\nSTDOUT: ${res.stdout}\nSTDERR: ${res.stderr}`
    );
  }
  assert.ok(res.stdout.includes(`PASS:${scenario}`), `Esperava PASS:${scenario}, veio: ${res.stdout}`);
}

test.after(() => {
  if (compiledDir) {
    fs.rmSync(compiledDir, { recursive: true, force: true });
  }
});

const SCENARIOS = [
  ['rst_mid_stream_direct', 'Proxy JVM: TCP RST no meio de serveDirectTail retoma do byte exato sem duplicar bytes'],
  ['rst_mid_stream_multiple_after_head', 'Proxy JVM: múltiplos TCP RSTs após head retomam dos offsets exatos e zeram tentativas ao progredir'],
  ['premature_fin_continuation', 'Proxy JVM: FIN antecipado continua do próximo byte até completar Content-Length'],
  ['upstream_read_timeout_recovery', 'Proxy JVM: timeout de leitura no upstream retoma do offset exato sem duplicação'],
  ['http_403_followed_by_fresh_url', 'Proxy JVM: HTTP 403 dispara forceRefresh=true e emenda URL nova byte a byte'],
  ['resume_200_instead_of_206_never_stitches', 'Proxy JVM: resposta 200 em retomada de range não é emendada após o head'],
  ['tail_failure_after_head', 'Proxy JVM: falha da cauda após head encerra limpo sem enviar lixo'],
  ['client_disconnected_stops_retries_and_refresh', 'Proxy JVM: cliente desconectado interrompe imediatamente e não renova URL abandonada'],
  ['never_exceeds_content_length', 'Proxy JVM: nunca escreve mais bytes que o Content-Length anunciado'],
];

for (const [scenario, title] of SCENARIOS) {
  test(title, (t) => {
    if (!toolchain) {
      t.skip('Toolchain JVM/Kotlin não disponível neste ambiente');
      return;
    }
    runJvmScenario(scenario);
  });
}
