# Sphero BOLT 웹 SDK 노트 (`src/sphero`)

## 1. 어떤 SDK가 있나

| SDK | BOLT 지원 | 웹(브라우저) 사용 | 비고 |
|---|---|---|---|
| **Sphero RVR SDK** (공식) | ✗ (RVR 전용, UART/BLE) | ✗ | BOLT와는 프로토콜 계열만 같음 |
| **Sphero Edu** (공식 앱/JS 블록·텍스트 프로그래밍) | ✓ | ✗ (Edu 앱 안에서만 실행) | 외부 웹앱에서 호출하는 공개 API 없음 |
| **spherov2.py** (커뮤니티, MIT) | ✓ | ✗ (Python + bleak) | **이 프로젝트의 프로토콜 레퍼런스** |
| 커뮤니티 JS 포트 (예: sphero.js / Node 기반 포트) | 일부 | 대부분 Node(noble) 기반 | 웹 번들/Web Bluetooth용으로 유지되는 BOLT 포트는 확인하지 못함 |

공식 BOLT용 웹 SDK는 없으므로, spherov2.py의 소스를 읽고 필요한 부분(패킷, 전원, 구동, LED, 센서)만 TypeScript로 포팅했다. 각 상수에는 출처 파일을 주석으로 달았다.

## 2. 왜 웹앱이 가능한가

- BOLT는 표준 BLE GATT 장치이며 광고 이름이 `SB-xxxx` 이다.
- Chrome/Edge의 **Web Bluetooth**로 `requestDevice({filters:[{namePrefix:'SB-'}], optionalServices:[...]})` → GATT 연결 → 특성(characteristic) 읽기/쓰기/알림이 가능하다.
- 프로토콜은 비공개 암호화가 없다. 연결 직후 **anti-DOS 문자열**을 한 번 쓰면 API를 쓸 수 있다.
- 지금까지 Web Bluetooth GATT 블록리스트에 이 UUID들이 올라 있다는 증거는 찾지 못했다. (실기 검증은 필요)

## 3. 프로토콜 요약 (모두 spherov2.py 기준)

**GATT**
- API 서비스 `00010001-574f-4f20-5370-6865726f2121`, 특성 `00010002-…` (명령 쓰기 + 응답/알림 겸용; `toy/__init__.py` ToyV2).
- anti-DOS 서비스 `00020001-…`, 특성 `00020005-…` 에 ASCII `usetheforce...band` 를 쓴다 (`toy/bolt.py` `_handshake`).
- 서비스 UUID는 spherov2(bleak)가 특성만 지정하므로 소스에 없고, Sphero의 공개 BLE 레이아웃을 따랐다. 실기에서 `getPrimaryService`가 실패하면 먼저 이 부분을 확인할 것.

**패킷** (`controls/v2.py`)
```
8D | FLAGS | [TID] | [SID] | DID | CID | SEQ | [ERR: 응답만] | DATA… | CHK | D8
```
- FLAGS: `is_response=0x01, requests_response=0x02, is_activity=0x08, has_target=0x10, has_source=0x20`. 요청은 `0x0A`, 타깃 포함 시 `0x3A`.
- CHK = `0xFF - (합계 & 0xFF)` (SOP~DATA, 이스케이프 전 기준).
- 이스케이프: `AB→AB 23`, `8D→AB 05`, `D8→AB 50` (SOP/EOP 제외 전체 바이트, 체크섬 포함).
- SEQ는 0~0xFE 순환. 알림(notification)은 SEQ=`0xFF`.
- BOLT는 프로세서가 2개: TID=`0x10|프로세서` (PRIMARY=1, SECONDARY=2), SID=`0x01`. 구동·매트릭스·센서는 SECONDARY, 메인 LED(8비트 마스크)는 PRIMARY, 전원/ping은 타깃 없음.
- BLE 쓰기는 20바이트씩 쪼개 `writeValueWithResponse`로 한 번에 하나씩, 패킷 사이 75 ms 간격 (`cmd_safe_interval`). 알림은 청크 단위로 도착하므로 `D8`까지 모아 프레임을 재조립한다.

**사용한 명령** (DID/CID)
| 기능 | DID | CID | 타깃 | 데이터 |
|---|---|---|---|---|
| ping | 16 | 0 | – | – |
| wake / sleep | 19 | 13 / 1 | – | – |
| 배터리 전압 | 19 | 3 | – | 응답 big-endian /100 (V) |
| 메인 LED | 26 | 28 | PRIMARY | `[mask=0x3F, R,G,B, R,G,B]` |
| 매트릭스 단색 / 끄기 | 26 | 47 | SECONDARY | `[R,G,B]` |
| 매트릭스 문자 | 26 | 66 | SECONDARY | `[R,G,B,ASCII]` |
| roll | 22 | 7 | SECONDARY | `[속도, 방향 hi, 방향 lo, flags]` |
| resetYaw | 22 | 6 | SECONDARY | – |
| 스트리밍 마스크 | 24 | 0 | SECONDARY | `[간격 u16, count u8, mask u32]` |
| 확장 마스크 | 24 | 12 | SECONDARY | `[mask u32]` |
| 주변광 읽기 | 24 | 48 | SECONDARY | 응답 float32 BE |
| 스트리밍 알림 | 24 | 2 (SEQ FF) | – | float32 BE 값들 |

**가속도계**: 마스크 `0x8000|0x4000|0x2000`(x,y,z)로 스트리밍을 켜면 알림 payload가 `[x,y,z]` float32(단위 g, 범위 ±8.19)로 온다. 켜는 순서는 spherov2의 `SensorControl.__update`와 같다(mask(0) → extended(0) → mask(간격)).

## 4. 코드 구조

- `types.ts` 앱이 의존하는 인터페이스 (`SpheroRobot`).
- `packet.ts` 인코딩/디코딩, 이스케이프, 체크섬, 시퀀스, 프레임 재조립, 응답 매처(타임아웃 5 s).
- `commands.ts` 명령 정의(DID/CID/타깃/페이로드)와 응답 파서.
- `client.ts` 전송 계층 독립 클라이언트(쓰기 큐, 청크 분할, 응답/알림 라우팅).
- `webBluetoothRobot.ts` 실제 BLE 연결 (`createWebBluetoothRobot`).
- `__tests__/protocol.test.ts` 손으로 계산한 바이트 벡터(계산 과정은 테스트 파일 주석)로 인코드/디코드/이스케이프/체크섬/스트리밍 알림/재연결 검증.

## 5. 한계

- **Chrome / Edge 데스크톱(Windows)만 지원**. Firefox, **iOS Safari는 Web Bluetooth 미지원**.
- HTTPS 또는 `localhost`에서만 동작.
- 장치마다 **사용자 제스처(클릭)로 `requestDevice`를 한 번씩** 호출해야 한다 (로봇 2대 = 버튼 2번). 페이지를 새로 고치면 다시 페어링.
- **탭이 열려 있어야** 한다. 백그라운드 탭은 타이머가 스로틀링되고, 탭을 닫으면 알람이 울리지 않는다. 절전 모드에서도 BLE가 끊길 수 있다.
- 한 번에 한 앱만 BOLT에 연결할 수 있다 (Sphero Edu 앱 등은 먼저 종료).
- **BOLT 주변광 센서는 LED 매트릭스 아래에 있다.** 조도를 측정하는 동안 매트릭스를 꺼 두어야(`clearMatrix`) 자기 빛을 읽지 않는다.
- 메인 LED 명령(IO cid 28)은 소스 기준으로 구현했으나 하드웨어에서 완전히 검증하지 못했다. 매트릭스(`setMatrixFill`)가 눈에 보이는 표시의 기본 수단이다.
- 코드는 하드웨어 없이 단위 테스트(바이트 벡터 및 모의 GATT 재연결 테스트)로만 검증되었다. 실기 연결 시 UUID/서비스 접근을 먼저 확인할 것.

## 6. 출처

spherov2.py (MIT) – `spherov2/controls/v2.py`, `toy/__init__.py`, `toy/bolt.py`, `helper.py`, `commands/{api_and_shell,power,drive,io,sensor}.py`, `utils.py`, `adapter/bleak_adapter.py`.
