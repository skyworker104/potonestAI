/** PhotoNest 서버 연동 — 서버 확인, 원본(위치정보 포함) 사진 업로드. */
import * as FileSystem from "expo-file-system";

export async function checkServer(serverUrl, timeoutMs = 8000) {
  // 없는 IP는 응답 없이 오래 매달린다 — 주소를 바꿔 볼 때 대화가 멈추지 않게 끊는다.
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(`${serverUrl}/api/status`, { method: "GET", signal: ctl.signal });
    if (!r.ok) throw new Error("서버 응답 오류");
    return r.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 핀 번호 확인 — 서버 화면에 지금 떠 있는 6자리가 맞는지(backend/upload.py /api/pair/check).
 * 틀리거나 시간이 지나면 status 403인 오류, 서버에 닿지 않으면 status 없는 오류.
 */
export async function checkPin(serverUrl, pin, timeoutMs = 6000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(`${serverUrl}/api/pair/check?pin=${encodeURIComponent(pin)}`, { signal: ctl.signal });
    if (!r.ok) {
      const e = new Error("핀 번호 확인 실패");
      e.status = r.status;
      throw e;
    }
    return r.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 사진/동영상 1개를 원본 그대로 업로드.
 * asset.localUri는 시스템 권한으로 접근한 원본이라 EXIF·GPS가 보존된다.
 * 반환 status: 'saved' | 'duplicate' | 'unsupported' | 'error'
 */
export async function uploadAsset(serverUrl, asset, device) {
  const uri = asset.localUri || asset.uri;
  const name = asset.filename || uri.split("/").pop();
  const res = await FileSystem.uploadAsync(`${serverUrl}/api/upload`, uri, {
    httpMethod: "POST",
    uploadType: FileSystem.FileSystemUploadType.MULTIPART,
    fieldName: "files",
    parameters: {
      device: device || "내폰",
      meta: JSON.stringify({ [name]: asset.modificationTime || asset.creationTime || 0 }),
    },
    mimeType: asset.mediaType === "video" ? "video/mp4" : "image/jpeg",
  });
  try {
    const body = JSON.parse(res.body);
    return body.results?.[0]?.status || (res.status < 300 ? "saved" : "error");
  } catch {
    return res.status < 300 ? "saved" : "error";
  }
}
