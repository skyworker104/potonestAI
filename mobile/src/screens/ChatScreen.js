/** 대화형 메인 화면 — 어시스턴트와 대화하며 연결·백업·자동설정. */
import React, { useEffect, useRef, useState } from "react";
import {
  View, Text, TextInput, TouchableOpacity, ScrollView,
  StyleSheet, KeyboardAvoidingView, Platform, ActivityIndicator, AppState,
} from "react-native";
import * as MediaLibrary from "expo-media-library";
import { CameraView, useCameraPermissions } from "expo-camera";
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";

import { analyze } from "../lib/assistant";
import * as Network from "expo-network";
import { parseServerQr, pinToServerUrl, displayAddress } from "../lib/serverAddress";
import { checkServer, checkPin } from "../lib/api";
import { diagnose } from "../lib/serverCheck";
import { readNetwork } from "../lib/network";
import { runBackup, cancelBackup } from "../lib/backup";
import { loadConfig, saveConfig } from "../lib/storage";
import { autoBackupStatus, requestAutoBackupPermissions, syncAutoBackup } from "../lib/autoBackup";
import {
  isSpeechAvailable, requestSpeechPermission, startListening, stopListening,
  useSpeechEvent, transcriptOf, sendRemote,
} from "../lib/remote";
import SettingsScreen from "./SettingsScreen";
import ServerScreen from "./ServerScreen";
import { C } from "../theme";

export default function ChatScreen() {
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState("");
  const [cfg, setCfg] = useState(null);
  const [scanning, setScanning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(null);
  const [albumModal, setAlbumModal] = useState(false);
  const [albums, setAlbums] = useState([]);
  const [selIds, setSelIds] = useState(new Set());
  const [screen, setScreen] = useState("chat");   // chat | settings | server
  const [listening, setListening] = useState(false);
  const [heard, setHeard] = useState("");         // 인식 중인 말 (중간 결과)
  const [awaiting, setAwaiting] = useState(null); // "server_ip" — 새 서버 주소를 물어본 상태
  const scannedRef = useRef(false);               // 한 번 찍으면 같은 QR이 연달아 들어와도 무시
  const scrollRef = useRef(null);
  const [perm, requestPerm] = useCameraPermissions();

  // ---- 리모콘 말하기: 인식 결과를 서버 화면의 명령으로 보낸다 ----
  const cfgRef = useRef(cfg);
  cfgRef.current = cfg;

  useSpeechEvent("result", (e) => {
    const text = transcriptOf(e);
    if (!text) return;
    if (!e.isFinal) { setHeard(text); return; }
    setHeard("");
    setListening(false);
    deliverRemote(text);
  });
  useSpeechEvent("end", () => { setListening(false); setHeard(""); });
  useSpeechEvent("error", (e) => {
    setListening(false);
    setHeard("");
    const why = e?.error === "no-speech" ? "말소리가 들리지 않았어요."
      : e?.error === "not-allowed" ? "마이크 권한이 없어요. 설정에서 허용해 주세요."
      : `음성 인식에 실패했어요 (${e?.error || "알 수 없음"}).`;
    addAI(why);
  });

  async function deliverRemote(text) {
    addUser(`🎙 ${text}`);
    const r = await sendRemote(cfgRef.current?.serverUrl, text);
    if (!r.ok) { addAI(r.error || "전달하지 못했어요."); return; }
    addAI(r.viewer
      ? `서버 화면에 “${text}”라고 전달했어요. 화면을 보세요!`
      : `“${text}”를 보냈는데, 서버 화면(PhotoNest)이 열려 있지 않은 것 같아요.\n태블릿·PC에서 PhotoNest 화면을 켜두면 바로 실행돼요.`);
  }

  async function toggleMic() {
    if (listening) { stopListening(); setListening(false); return; }
    if (!cfg?.serverUrl) {
      addAI("리모콘을 쓰려면 먼저 서버에 연결해야 해요. ‘QR 스캔’을 눌러주세요.");
      return;
    }
    if (!isSpeechAvailable()) {
      addAI("이 빌드에는 음성 인식이 들어 있지 않아요. 최신 앱으로 업데이트해 주세요.\n그동안에는 아래 입력창에 명령을 적어 ‘리모콘 전송’을 쓰실 수 있어요.");
      return;
    }
    if (!(await requestSpeechPermission())) {
      addAI("마이크 권한이 필요해요. 설정에서 마이크 접근을 허용해 주세요.");
      return;
    }
    try {
      startListening();
      setListening(true);
      setHeard("");
    } catch (e) {
      addAI(e.message || "음성 인식을 시작하지 못했어요.");
    }
  }

  useEffect(() => {
    (async () => {
      const c = await loadConfig();
      setCfg(c);
      addAI(
        c.serverUrl
          ? `다시 오셨네요! ‘${c.device}’ 백업을 도와드릴게요. “백업 시작”이라고 해보세요.`
          : "안녕하세요! 사진을 회원님의 PhotoNest 서버로 백업하는 PhotoNest 업로더예요.\n원본 화질과 촬영 위치(GPS)를 그대로 보존해 올려드려요.\n\n먼저 서버 화면의 ‘폰 연결’ 탭에서 연결 QR을 띄워 주세요(서버에 “핸드폰 연결용 QR 띄워줘”). 아래 ‘QR 스캔’을 누르거나 설정의 핀 번호, 서버 주소 입력으로도 연결돼요."
      );
      if (c.serverUrl) checkConnection(c.serverUrl, true);
    })();
  }, []);

  // 자동 백업 쪽에 설정을 맞춘다 — 켤 때, 그리고 서버·폴더·범위·자동 백업 설정이 바뀔 때마다
  const syncKey = cfg && JSON.stringify([cfg.serverUrl, cfg.autoBackup, cfg.wifiOnly, cfg.device, cfg.scope, cfg.albums]);
  useEffect(() => {
    if (!cfg) return;
    syncAutoBackup(cfg).catch((e) => addAI("자동 백업 예약에 실패했어요: " + (e.message || "알 수 없는 오류")));
  }, [syncKey]);

  // 예전 버전에서 자동 백업을 켜 둔 분께 새로 필요한 권한(알림·배터리)을 한 번만 여쭙는다
  useEffect(() => {
    if (!cfg?.autoBackup || cfg.autoPermAsked) return;
    (async () => {
      const st = await autoBackupStatus();
      if (st && !(st.batteryExempt && st.notificationsEnabled)) {
        addAI("앱을 켜지 않아도 자동 백업이 되도록 알림과 배터리 사용 권한을 허용해 주세요.");
        await requestAutoBackupPermissions();
      }
      setCfg(await saveConfig({ autoPermAsked: true }));
    })();
  }, [cfg?.autoBackup, cfg?.autoPermAsked]);

  // 앱을 다시 열 때(백그라운드 → 앞으로)도 서버에 닿는지 다시 본다 — 안드로이드의 '다시 실행'은 대개 이어 열기다
  useEffect(() => {
    let last = AppState.currentState;
    const sub = AppState.addEventListener("change", async (next) => {
      if (last.match(/inactive|background/) && next === "active") {
        const c = await loadConfig();
        if (c.serverUrl) checkConnection(c.serverUrl, false);
      }
      last = next;
    });
    return () => sub.remove();
  }, []);

  /** 서버 연결 점검(2027-01-01) — 같은 와이파이인지(폰 IP·서버 IP 앞 세 자리)까지 가려 대화창에 알린다.
   *  처음 켤 땐 결과를 늘 알리고, 다시 열 땐 상태가 바뀌었을 때만(같은 안내를 되풀이하지 않게). */
  const connRef = useRef(null);
  const busyRef = useRef(false);
  busyRef.current = busy;
  async function checkConnection(serverUrl, always) {
    const net = await readNetwork();
    const problem = await diagnose({
      serverUrl, netState: net, ping: checkServer,
      backingUp: busyRef.current || !!(await autoBackupStatus())?.running,
    });
    const key = problem ? problem.title : "ok";
    if (!always && connRef.current === key) return;
    connRef.current = key;
    addAI(problem
      ? `⚠️ ${problem.title}\n${problem.body}`
      : `✅ 서버(${displayAddress(serverUrl)})에 연결돼 있어요${net?.ip ? ` — 폰(${net.ip})과 같은 와이파이예요` : ""}.`);
  }

  function push(role, text) {
    setMessages((m) => [...m, { role, text, key: String(Date.now() + Math.random()) }]);
    setTimeout(() => scrollRef.current?.scrollToEnd({ animated: true }), 50);
  }
  const addAI = (t) => push("ai", t);
  const addUser = (t) => push("user", t);

  async function handle(text) {
    addUser(text);
    const ctx = {
      connected: !!cfg?.serverUrl, serverUrl: cfg?.serverUrl,
      backing: busy, done: progress?.done, total: progress?.total,
      awaiting,
    };
    const r = analyze(text, ctx);
    setAwaiting(r.awaiting || null);
    addAI(r.reply);
    if (r.action) await runAction(r.action);
  }

  async function runAction(action) {
    switch (action.type) {
      case "connect":
        return doConnect(action.serverUrl);
      case "open_qr_scanner":
        return openScanner();
      case "connect_pin":
        return connectByPin(action.pin);
      case "set_auto": {
        const next = await saveConfig({ autoBackup: action.value, wifiOnly: !!action.wifiOnly });
        if (action.value) {
          if (!(await ensureMediaPermission())) {
            addAI("자동 백업을 하려면 사진 접근 권한이 필요해요. 폰 설정에서 사진 접근을 ‘모두 허용’으로 바꿔 주세요.");
          }
          await requestAutoBackupPermissions();
          await saveConfig({ autoPermAsked: true });
        }
        setCfg(action.value ? { ...next, autoPermAsked: true } : next);
        return;
      }
      case "set_scope": {
        const scope = action.range ? { range: action.range, count: action.count } : cfg.scope;
        const next = await saveConfig({ scope });
        setCfg(next);
        return;
      }
      case "start_backup":
        return doBackup(action);
      case "pause_backup":
        cancelBackup();
        return;
      case "pick_albums":
        return openAlbumPicker();
      case "open_server_photos":
        // 앱 안 웹뷰로 — PC와 동일한 검색·타임라인·앨범. 대화창으로 바로 돌아온다.
        if (cfg?.serverUrl) setScreen("server");
        return;
      case "open_settings":
        setScreen("settings");
        return;
      case "remote_speak":
        return toggleMic();
      default:
        return;
    }
  }

  async function openAlbumPicker() {
    if (!(await ensureMediaPermission())) {
      addAI("폴더 목록을 보려면 사진 접근 권한이 필요해요. 설정에서 허용해 주세요.");
      return;
    }
    const list = await MediaLibrary.getAlbumsAsync({ includeSmartAlbums: true });
    const withAssets = list
      .filter((a) => a.assetCount > 0)
      .sort((a, b) => b.assetCount - a.assetCount);
    setAlbums(withAssets);
    const c = await loadConfig();
    setSelIds(new Set((c.albums || []).map((a) => a.id)));
    setAlbumModal(true);
  }

  function toggleAlbum(id) {
    setSelIds((prev) => {
      const n = new Set(prev);
      n.has(id) ? n.delete(id) : n.add(id);
      return n;
    });
  }

  async function saveAlbums() {
    const chosen = albums
      .filter((a) => selIds.has(a.id))
      .map((a) => ({ id: a.id, title: a.title }));
    const next = await saveConfig({ albums: chosen });
    setCfg(next);
    setAlbumModal(false);
    addAI(
      chosen.length
        ? `백업 폴더를 ${chosen.length}개로 정했어요: ${chosen.map((a) => a.title).join(", ")}.\n“백업 시작”이라고 하면 이 폴더들만 올려요. 언제든 “폴더 선택”으로 바꿀 수 있어요.`
        : "폴더를 선택하지 않아 전체 사진을 백업하도록 했어요."
    );
  }

  async function doConnect(serverUrl) {
    // 저장은 연결이 확인된 뒤에만 — 틀린 주소로 바꿔 기존 연결을 잃지 않게.
    const prev = (await loadConfig()).serverUrl;
    const changing = !!prev && prev !== serverUrl;
    try {
      await checkServer(serverUrl);
      const next = await saveConfig({ serverUrl });
      setCfg(next);
      addAI(changing
        ? `✅ 서버 주소를 바꿨어요: ${displayAddress(prev)} → ${displayAddress(serverUrl)}\n백업·자동백업·서버 사진 보기 모두 새 주소로 연결돼요.`
        : `✅ 연결됐어요! 이제 “백업 시작”이라고 하면 사진을 올려드려요. “와이파이에서 자동으로 올려줘”라고 하면 알아서 백업해 둘게요.`);
    } catch {
      addAI(
        `‘${displayAddress(serverUrl)}’에 연결하지 못했어요. 확인해 주세요:\n` +
        "① 폰과 서버가 같은 와이파이인지\n" +
        "② 서버(태블릿·PC)에서 PhotoNest가 켜져 있는지\n" +
        "③ 주소가 맞는지 (예: 192.168.0.10:8765)\n" +
        (changing
          ? `기존 주소(${displayAddress(prev)})는 그대로 두었어요. 새 주소를 다시 말씀하시거나 ‘QR 스캔’으로 찍어 주세요.`
          : "주소를 직접 입력해 다시 시도하셔도 돼요.")
      );
      if (changing) setAwaiting("server_ip");
    }
  }

  /** 핀 번호로 연결 — 서버 화면 연결 QR 아래 6자리. 앞 3자리 = 서버 IP 끝자리라 폰 IP 앞 세 자리에 붙여
   *  서버를 찾고, 서버가 나머지로 '지금 화면에 뜬 그 서버'인지 확인한다(backend/upload.py /api/pair). */
  async function connectByPin(pin) {
    let phoneIp = null;
    try { phoneIp = await Network.getIpAddressAsync(); } catch {}
    const url = pinToServerUrl(pin, phoneIp);
    if (!url) {
      addAI("폰의 와이파이 주소를 알 수 없어 핀 번호로 서버를 찾지 못했어요. 와이파이에 연결돼 있는지 확인하거나 ‘QR 스캔’으로 찍어 주세요.");
      return;
    }
    try {
      await checkPin(url, pin);
    } catch (e) {
      addAI(e.status === 403
        ? "핀 번호가 맞지 않거나 시간이 지났어요(10분). 서버 화면에 떠 있는 번호를 다시 확인해 주세요."
        : `핀 번호로 서버(${displayAddress(url)})를 찾지 못했어요. 폰과 서버가 같은 와이파이인지 확인하거나 ‘QR 스캔’으로 찍어 주세요.`);
      return;
    }
    addAI(`핀 번호가 맞아요: ${displayAddress(url)}`);
    return doConnect(url);
  }

  /** 설정 화면 등에서 "대화로 변경" — 어시스턴트가 새 주소를 묻는 데서 시작. */
  function startChangeServer() {
    setScreen("chat");
    const r = analyze("서버 주소 변경", { connected: !!cfg?.serverUrl, serverUrl: cfg?.serverUrl });
    setAwaiting(r.awaiting || null);
    addAI(r.reply);
  }

  async function ensureMediaPermission() {
    // 이미 허용된 권한을 또 요청하면 최신 안드로이드에선 창 없이 바로 답이 오고, RN은 그 답을 화면이 다시
    // 앞으로 올 때까지 전하지 않아 여기서 멈춘다 — 먼저 확인하고 없을 때만 요청한다
    const now = await MediaLibrary.getPermissionsAsync(false, ["photo", "video"]);
    if (now.status === "granted") return true;
    const { status } = await MediaLibrary.requestPermissionsAsync(false, ["photo", "video"]);
    return status === "granted";
  }

  async function doBackup(action) {
    if (busy) { addAI("이미 백업 중이에요. ‘얼마나 했어?’로 진행상황을 볼 수 있어요."); return; }
    if (!(await ensureMediaPermission())) {
      addAI("사진 접근 권한이 필요해요. 설정에서 사진 접근을 허용해 주세요.");
      return;
    }
    if ((await autoBackupStatus())?.running) {
      addAI("지금 자동 백업이 올리고 있어요. 끝나면 알림으로 알려드릴게요.");
      return;
    }
    setBusy(true); setProgress({ done: 0, total: 0, saved: 0, duplicate: 0, error: 0 });
    // 업로드 중 화면 꺼짐 방지 — 절전으로 앱이 백그라운드 전환되며 업로드가
    // 끊기는 것을 막는다 (다른 앱으로 전환해도 OS가 잠시 이어 돌리고,
    // 중단된 분량은 다음 백업/자동백업이 중복 없이 이어서 올린다)
    try { await activateKeepAwakeAsync("backup"); } catch {}
    try {
      const stat = await runBackup(
        { scope: action.range ? { range: action.range, count: action.count } : cfg.scope, media: action.media },
        (p) => setProgress(p)
      );
      addAI(`백업 완료! 새로 ${stat.saved}장 올렸어요${stat.duplicate ? `, 이미 있던 ${stat.duplicate}장은 건너뛰었어요` : ""}${stat.error ? `, ${stat.error}장은 실패했어요` : ""}. 사진의 위치정보도 그대로 보존됐어요.`);
    } catch (e) {
      addAI("백업 중 문제가 생겼어요: " + (e.message || "알 수 없는 오류"));
    } finally {
      try { deactivateKeepAwake("backup"); } catch {}
      setBusy(false);
    }
  }

  async function openScanner() {
    if (!perm?.granted) {
      const res = await requestPerm();
      if (!res.granted) { addAI("카메라 권한이 없어 QR을 못 읽어요. 서버 주소를 직접 입력해 주세요."); return; }
    }
    scannedRef.current = false;
    setScanning(true);
  }

  function onScanned({ data }) {
    if (scannedRef.current) return;
    scannedRef.current = true;
    setScanning(false);
    setAwaiting(null);
    // 서버 화면의 QR — 연결 QR(…/connect?pin=), 전용 앱(…/download/app), 예전 1번(…/upload) 모두 서버 주소가 들어 있다.
    const url = parseServerQr(data);
    if (!url) {
      addAI("PhotoNest 서버 QR이 아니에요. 서버 화면의 ‘폰 연결’ 탭에 있는 QR을 찍어 주세요.");
      return;
    }
    addAI(`QR을 읽었어요: ${displayAddress(url)}`);
    doConnect(url);
  }

  if (scanning) {
    return (
      <View style={{ flex: 1, backgroundColor: "#000" }}>
        <CameraView style={{ flex: 1 }} barcodeScannerSettings={{ barcodeTypes: ["qr"] }} onBarcodeScanned={onScanned} />
        <TouchableOpacity style={s.scanCancel} onPress={() => setScanning(false)}>
          <Text style={{ color: "#fff", fontSize: 16 }}>닫기</Text>
        </TouchableOpacity>
        <Text style={s.scanHint}>서버 화면의 연결 QR을 비춰주세요</Text>
      </View>
    );
  }

  if (screen === "settings") {
    return (
      <SettingsScreen
        cfg={cfg}
        onClose={() => setScreen("chat")}
        onPickAlbums={() => { setScreen("chat"); openAlbumPicker(); }}
        onOpenServer={() => setScreen("server")}
        onScanServer={() => { setScreen("chat"); openScanner(); }}
        onChangeServerByChat={startChangeServer}
        onConnectPin={(pin) => { setScreen("chat"); addAI(`핀 번호 ${pin.slice(0, 3)} ${pin.slice(3)}(으)로 서버를 찾아볼게요…`); connectByPin(pin); }}
      />
    );
  }

  if (screen === "server") {
    return <ServerScreen serverUrl={cfg?.serverUrl} onClose={() => setScreen("chat")} />;
  }

  if (albumModal) {
    return (
      <View style={s.root}>
        <View style={s.header}>
          <Text style={s.logo}>📁 백업할 폴더 선택</Text>
          <Text style={s.sub}>{selIds.size}개 선택됨 · 비우면 전체 사진 백업</Text>
        </View>
        <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 12 }}>
          {albums.map((a) => {
            const on = selIds.has(a.id);
            return (
              <TouchableOpacity key={a.id} style={[s.albumRow, on && s.albumRowOn]} onPress={() => toggleAlbum(a.id)}>
                <Text style={[s.albumCheck, on && { color: C.accent }]}>{on ? "☑" : "☐"}</Text>
                <Text style={s.albumTitle} numberOfLines={1}>{a.title}</Text>
                <Text style={s.albumCount}>{a.assetCount}장</Text>
              </TouchableOpacity>
            );
          })}
          {!albums.length && <Text style={{ color: C.muted, padding: 20 }}>표시할 앨범이 없어요.</Text>}
        </ScrollView>
        <View style={s.albumActions}>
          <TouchableOpacity style={s.albumCancel} onPress={() => setAlbumModal(false)}>
            <Text style={{ color: C.text }}>취소</Text>
          </TouchableOpacity>
          <TouchableOpacity style={s.albumSave} onPress={saveAlbums}>
            <Text style={{ color: "#fff", fontWeight: "600" }}>이 폴더로 설정</Text>
          </TouchableOpacity>
        </View>
      </View>
    );
  }

  return (
    <KeyboardAvoidingView style={s.root} behavior={Platform.OS === "ios" ? "padding" : undefined}>
      <View style={s.header}>
        <View style={{ flex: 1 }}>
          <Text style={s.logo}>📷 PhotoNest 업로더</Text>
          <Text style={s.sub}>
            {cfg?.serverUrl ? `연결됨 · ${cfg.autoBackup ? "자동백업 켜짐" : "수동"}` : "서버 미연결"}
            {cfg?.albums?.length
              ? ` · 폴더 ${cfg.albums.length}개`
              : cfg?.serverUrl ? " · 전체 사진" : ""}
          </Text>
        </View>
        <TouchableOpacity
          style={s.gear}
          onPress={() => setScreen("settings")}
          accessibilityLabel="설정"
        >
          <Text style={{ fontSize: 20 }}>⚙️</Text>
        </TouchableOpacity>
      </View>

      <ScrollView ref={scrollRef} style={s.log} contentContainerStyle={{ padding: 14 }}>
        {messages.map((m) => (
          <View key={m.key} style={[s.bubble, m.role === "user" ? s.user : s.ai]}>
            <Text style={s.bubbleText}>{m.text}</Text>
          </View>
        ))}
        {busy && progress && (
          <View style={[s.bubble, s.ai]}>
            <ActivityIndicator color={C.accent} />
            <Text style={s.bubbleText}>백업 중… {progress.done}/{progress.total} (올림 {progress.saved})</Text>
          </View>
        )}
      </ScrollView>

      {listening && (
        <View style={s.listening}>
          <Text style={s.listeningText}>
            🎙 듣고 있어요 — {heard || "말씀하세요"}
          </Text>
          <TouchableOpacity onPress={toggleMic}>
            <Text style={{ color: C.accent, fontSize: 13 }}>중지</Text>
          </TouchableOpacity>
        </View>
      )}

      <View style={s.quick}>
        {["백업 시작", "서버 사진 보기", "리모콘", "폴더 선택", "와이파이 자동백업", "얼마나 했어?", "QR 스캔", "서버 IP 변경", "도움말"].map((q) => (
          <TouchableOpacity key={q} style={s.chip} onPress={() => (q === "QR 스캔" ? openScanner() : handle(q))}>
            <Text style={s.chipText}>{q}</Text>
          </TouchableOpacity>
        ))}
      </View>

      <View style={s.composer}>
        <TouchableOpacity
          style={[s.mic, listening && s.micOn]}
          onPress={toggleMic}
          accessibilityLabel="리모콘 말하기"
        >
          <Text style={{ fontSize: 19 }}>{listening ? "⏹" : "🎙"}</Text>
        </TouchableOpacity>
        <TextInput
          style={s.input} value={input} onChangeText={setInput}
          placeholder="예: 최근 사진만 올려줘" placeholderTextColor={C.muted}
          onSubmitEditing={() => { if (input.trim()) { handle(input.trim()); setInput(""); } }}
        />
        <TouchableOpacity style={s.send} onPress={() => { if (input.trim()) { handle(input.trim()); setInput(""); } }}>
          <Text style={{ color: "#fff" }}>전송</Text>
        </TouchableOpacity>
      </View>
    </KeyboardAvoidingView>
  );
}

const s = StyleSheet.create({
  root: { flex: 1, backgroundColor: C.bg },
  listening: {
    flexDirection: "row", alignItems: "center", gap: 10,
    marginHorizontal: 12, marginBottom: 6, padding: 11, borderRadius: 12,
    backgroundColor: "rgba(79,140,255,.14)", borderWidth: 1, borderColor: C.accent,
  },
  listeningText: { flex: 1, color: C.text, fontSize: 13 },
  mic: {
    width: 46, borderRadius: 10, alignItems: "center", justifyContent: "center",
    backgroundColor: C.panel2, borderWidth: 1, borderColor: "#2c3245",
  },
  micOn: { backgroundColor: "rgba(79,140,255,.22)", borderColor: C.accent },
  header: {
    padding: 16, paddingTop: 54, borderBottomColor: "#262b3a", borderBottomWidth: 1,
    flexDirection: "row", alignItems: "center", gap: 10,
  },
  gear: {
    width: 40, height: 40, borderRadius: 20, alignItems: "center", justifyContent: "center",
    backgroundColor: C.panel2, borderWidth: 1, borderColor: "#2c3245",
  },
  logo: { color: C.text, fontSize: 19, fontWeight: "700" },
  sub: { color: C.muted, fontSize: 12, marginTop: 4 },
  log: { flex: 1 },
  bubble: { maxWidth: "88%", padding: 11, borderRadius: 14, marginBottom: 10 },
  user: { alignSelf: "flex-end", backgroundColor: C.user },
  ai: { alignSelf: "flex-start", backgroundColor: C.ai },
  bubbleText: { color: C.text, fontSize: 14, lineHeight: 20 },
  quick: { flexDirection: "row", flexWrap: "wrap", gap: 6, paddingHorizontal: 12, paddingBottom: 6 },
  chip: { backgroundColor: C.panel2, borderColor: "#2c3245", borderWidth: 1, borderRadius: 14, paddingVertical: 6, paddingHorizontal: 11 },
  chipText: { color: C.text, fontSize: 12.5 },
  composer: { flexDirection: "row", gap: 8, padding: 12, paddingBottom: 28, backgroundColor: C.panel },
  input: { flex: 1, backgroundColor: C.panel2, borderColor: "#2c3245", borderWidth: 1, borderRadius: 10, color: C.text, paddingHorizontal: 13, paddingVertical: 10, fontSize: 14 },
  send: { backgroundColor: C.accent, borderRadius: 10, paddingHorizontal: 18, justifyContent: "center" },
  scanCancel: { position: "absolute", top: 50, right: 20, backgroundColor: "rgba(0,0,0,.5)", padding: 12, borderRadius: 24 },
  scanHint: { position: "absolute", bottom: 60, alignSelf: "center", color: "#fff", backgroundColor: "rgba(0,0,0,.5)", padding: 10, borderRadius: 8 },
  albumRow: { flexDirection: "row", alignItems: "center", gap: 10, padding: 13, borderRadius: 10, marginBottom: 6, backgroundColor: C.panel2, borderWidth: 1, borderColor: "#2c3245" },
  albumRowOn: { borderColor: C.accent, backgroundColor: "rgba(79,140,255,.12)" },
  albumCheck: { color: C.muted, fontSize: 18 },
  albumTitle: { color: C.text, fontSize: 14, flex: 1 },
  albumCount: { color: C.muted, fontSize: 12 },
  albumActions: { flexDirection: "row", gap: 10, padding: 12, paddingBottom: 28, backgroundColor: C.panel },
  albumCancel: { flex: 1, alignItems: "center", justifyContent: "center", paddingVertical: 13, borderRadius: 10, borderWidth: 1, borderColor: "#2c3245" },
  albumSave: { flex: 2, alignItems: "center", justifyContent: "center", paddingVertical: 13, borderRadius: 10, backgroundColor: C.accent },
});
