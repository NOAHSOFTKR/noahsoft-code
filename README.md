# CVP CLI (`cvp`)

Anthropic 공식 **Claude Agent SDK**(`@anthropic-ai/claude-agent-sdk`)로 만든 독립형 터미널 에이전트입니다.
Console API 키(`ANTHROPIC_API_KEY`)로만 인증하며, CVP(Cyber Verification Program) 승인 조직에서 허용된 모델을 CLI에서 쓰기 위한 도구입니다.
기존 Claude Code CLI를 실행하는 래퍼가 아니라, SDK의 `query()` API를 직접 사용합니다.

## 설치

Windows PowerShell에서 설치 스크립트를 내려받아 실행합니다.

```powershell
$installer = Join-Path $env:TEMP 'cvp-install.ps1'
Invoke-WebRequest 'https://raw.githubusercontent.com/NOAHSOFTKR/noahsoft-code/main/install.ps1' -OutFile $installer
powershell.exe -NoProfile -ExecutionPolicy Bypass -File $installer
```

Node.js 24 이상과 Git for Windows를 확인하고, 없으면 WinGet으로 설치합니다. WinGet이 없는 PC에서는 두 프로그램을 먼저 설치한 뒤 다시 실행하세요. 설치 중 Windows가 관리자 승인을 요청할 수 있습니다.

기본 설치 폴더는 `%LOCALAPPDATA%\Programs\noahsoft-code`, 명령 폴더는 `%LOCALAPPDATA%\Programs\noahsoft-code-bin`입니다. 명령 폴더를 사용자 PATH 앞에 등록하며, **새 터미널**에서 `cvp --version`으로 확인합니다. API 키와 모델은 아래 방법으로 별도 설정합니다.

같은 스크립트를 다시 실행하면 저장소·브랜치와 추적 파일 변경 여부를 확인하고 `git pull --ff-only` 후 다시 빌드합니다. 기존 작업 파일을 강제로 초기화하지 않습니다. 경로 지정은 `-InstallDirectory "C:\Tools\cvp" -BinDirectory "C:\Tools\cvp-bin"`, 선행 프로그램 자동 설치 생략은 `-SkipPrerequisites`, 사용자 PATH 등록 생략은 `-SkipPathUpdate`를 사용합니다.

소스에서 직접 설치할 수도 있습니다.

```bash
git clone https://github.com/NOAHSOFTKR/noahsoft-code.git
cd noahsoft-code
npm ci
npm run build
npm link
cvp
```

수동 설치의 전역 명령 폴더는 Windows에서 `npm prefix -g`, Linux/macOS에서는 그 경로의 `bin` 하위 폴더이며 PATH에 있어야 합니다.

요구 사항: Node.js 24 이상. Windows의 `Bash` 도구에는 Git for Windows(Git Bash)가 필요하며, PowerShell 명령은 Git Bash에서 `powershell.exe`를 호출해 실행할 수 있습니다. 별도 `PowerShell` 도구 노출 여부는 SDK 런타임에 따라 다릅니다.

## 환경변수

`.env.example`을 `.env`로 복사하거나(작업 디렉터리의 `.env`를 자동으로 읽음) 셸에서 설정합니다.

작업 폴더는 내려받은 저장소일 수 있으므로 `.env`에서는 `ANTHROPIC_API_KEY`, `CVP_MODEL`, `CVP_EFFORT`, `CVP_MAX_SESSION_COST_USD`, `CVP_EXPECTED_ORG_ID`만 읽습니다. `ANTHROPIC_BASE_URL`, `CVP_PERMISSION_MODE`, `CVP_HOME`, `NODE_OPTIONS`, 프록시 등 그 밖의 항목은 적용하지 않고 시작할 때 이름을 경고로 알려 줍니다. 이런 값은 셸 환경변수나 `cvp config`로 설정하세요. 셸에 이미 있는 값은 `.env`가 덮어쓰지 않습니다.

| 변수 | 설명 |
|---|---|
| `ANTHROPIC_API_KEY` | **필수.** Console(platform.claude.com)에서 발급한 CVP 조직의 API 키 (`sk-ant-api…`) |
| `CVP_EFFORT` | 추론 노력: `low`, `medium`, `high`, `xhigh`, `max`. 미지정 시 SDK 기본 동작 유지 |
| `CVP_MODEL` | 사용할 모델 ID. **기본값 없음**(하드코딩 금지) |
| `CVP_MAX_SESSION_COST_USD` | 세션당 예상 비용 한도. 기본 `1.00` |
| `CVP_EXPECTED_ORG_ID` | (선택) CVP 조직 ID. `cvp verify`가 API 응답 헤더의 조직 ID와 대조 |
| `CVP_HOME` | (선택) 설정·세션·사용량 저장 위치. 기본 `~/.cvp` |
| `CVP_PERMISSION_MODE` | (선택) 기본 권한 모드: `default` \| `acceptEdits` \| `plan` \| `bypass` \| `fullbypass` \| `auto` |
| `CVP_PERMISSION_CLASSIFIER_MODEL` | (선택) `auto` 모드에서 대화 문맥을 해석할 모델 ID. 미지정 시 현재 세션 모델 |
| `CVP_DEBUG` | (선택) `1`이면 Agent 런타임 stderr 출력 |

PowerShell:
```powershell
$env:ANTHROPIC_API_KEY = "sk-ant-api03-..."
$env:CVP_MODEL = "<model-id>"
cvp
```
Linux:
```bash
export ANTHROPIC_API_KEY=sk-ant-api03-...
export CVP_MODEL=<model-id>
cvp
```

## 사용법

```bash
cvp                                  # 대화형 모드
cvp -p "현재 디렉터리의 코드를 분석해줘"   # 단일 프롬프트 실행 후 종료 (--json 가능)
cvp --effort high                    # 이번 실행의 추론 노력 지정
cvp config set effort high           # 기본 추론 노력 저장 (해제: cvp config unset effort)
cvp --model <model-id>               # 이번 실행의 모델 지정
cvp --resume <session-id>            # 세션 재개   (-c: 가장 최근 세션 이어가기)
cvp models                           # 조회 가능한 모델 목록 (GET /v1/models)
cvp models --verify                  # 각 모델에 실제 호출해 사용 권한 검증 (소량 과금)
cvp verify [model-id]                # API 키·조직·모델 접근 검증
cvp sessions                         # 저장된 세션 목록
cvp config set model <model-id>      # 기본 모델 저장
cvp config set budget 2.5            # 세션 예산 저장
```

우선순위: 명령행 옵션 > 환경변수 > `~/.cvp/config.json`.

### 대화형 내부 명령어

| 명령어 | 기능 |
|---|---|
| `/help` | 명령어 안내 |
| `/config`, `/setting` | 입력 설정 보기와 즉시 변경 |
| `/ui` | 대화형 작업 모드 켜기·끄기 |
| `/model [id]` | 모델 조회 / 변경 (실제 API 호출로 권한 검증 후에만 적용) |
| `/mode [모드]` | 권한 모드 조회 / 변경 (Shift+Tab으로도 순환) |
| `/permissions [auto\|context\|history\|explain\|revoke\|reset]` | 문맥 자동 권한(`auto`) 관리. [문맥 자동 권한](#문맥-자동-권한-auto) 참고 |
| `/models` | 조회 가능한 모델 목록 |
| `/diff [turn [번호]]` | 현재 Git 변경 보기. `turn`을 붙이면 턴별 패치 보기 |
| `/status` | 대화형 상태 패널 숨기기·표시 전환 (파이프에서는 상태 출력) |
| `/usage` | 토큰 사용량·예상 비용·압축/캐시 상태 |
| `/context`, `/autocompact` | 자동 압축 설정 상태·컨텍스트 예상 여유 (조회만) |
| `/cache` | 마지막 요청 캐시 읽기·쓰기 실측과 재사용 추정 |
| `/compact [요약 지침]` | 현재 세션 대화 수동 요약·압축 |
| `/todos` | 부모·서브에이전트의 할 일과 진행도 |
| `/tasks` | 세션의 명령·서브에이전트 작업 목록 |
| `/task <id> [id ...]` | 작업 상태·결과 조회 |
| `/stop <id>` | 해당 작업 중단 |
| `/clear` | 현재 대화 초기화(새 세션) |
| `/sessions` | 저장된 세션 목록 |
| `/resume [번호\|ID]` | 이전 세션 재개 |
| `/exit` | 종료 |

대화형 터미널은 기본으로 전체 폭에 대화와 입력창을 표시하고, 모델·권한·남은 예산은 한 줄에 요약합니다. `/status`로 기존 상세 상태 패널을 열거나 닫을 수 있습니다. 상태는 로컬 세션 정보로 갱신하며 화면 갱신만을 위한 모델 API 호출은 하지 않습니다. 폭이 좁은 터미널에서는 패널을 아래에 배치합니다. Tab으로 상태 패널 이동을 선택하고 PgUp/PgDn으로 가려진 항목을 볼 수 있습니다.

Git 작업 폴더에서는 턴 전후 파일 내용을 비교해 달라진 파일 수와 이름을 응답 뒤에 표시합니다. 요약에 나온 **`/diff turn <번호>`**를 실행하면 해당 턴의 파일별 패치를 볼 수 있습니다. `/diff turn`은 가장 최근 턴을 열며, 최근 5개 턴의 패치와 명령 결과를 세션별로 로컬에 저장합니다. `cvp --resume <ID>`, `cvp --continue`, 또는 `/resume <ID>`로 재개하면 이어진 턴 번호로 기록을 다시 열 수 있습니다. 이 기능이 추가되기 전의 기록은 복원할 수 없습니다. 턴 전에 이미 있던 변경은 턴 전후 차이에 포함되지 않으며, 턴 안에서 커밋한 파일도 내용 차이가 남아 있으면 표시됩니다. 같은 시간에 외부에서 바꾼 파일은 포함될 수 있습니다. Git이 무시하는 미추적 파일은 제외되며, 비교에는 파일 500개와 총 32 MiB 제한이 있습니다. 바이너리 또는 큰 패치는 표시를 생략할 수 있습니다.

`/diff`는 현재 작업 폴더 전체의 staged·unstaged 패치와 untracked 파일 목록을 보여줍니다. 턴 종료 요약에는 CVP가 SDK에서 관측한 Bash·PowerShell 명령의 결과도 표시합니다. **`/checks turn <번호>`**에서 명령, 성공·실패·미확인 상태, 출력과 SDK가 제공한 종료 코드를 볼 수 있습니다. `/checks`는 가장 최근 턴을 열고 실패를 먼저 표시합니다. 턴 요약에는 첫 실패 명령과 **`/checks failed turn <번호>`** 안내가 나옵니다. 이 명령은 해당 턴의 실패 결과만 보여줍니다. 도구 결과가 없거나 백그라운드 실행으로 넘어가면 미확인으로 표시합니다. 명령이 성공했다는 표시만으로 테스트가 통과했다고 판단하지 않습니다. 기록은 최상위 턴당 명령 50개, 명령당 출력 8,000자로 제한되며 최근 5개 턴을 실행 중에 보관합니다.

**`/review turn <번호>`**는 해당 턴의 패치와 실패 명령 최대 5개의 출력 발췌를 별도 검토 세션에 보내 문제점과 검증 누락을 확인합니다. `/review`는 가장 최근 턴을 대상으로 합니다. 검토 세션에는 도구가 없으며 모델 호출 비용은 현재 세션 예산에 반영됩니다. 패치와 실패 기록이 모두 없으면 검토를 시작할 수 없습니다.

턴 기록은 `CVP_HOME/turn-history`에 저장됩니다. CVP가 인식하는 API 키 형식은 가리지만, 패치나 명령 출력에 포함된 다른 민감한 값은 로컬 기록과 검토 요청에 남을 수 있습니다.

작업 중 Steer를 사용할 수 있으면 대기 목록에 `Alt+Q 선택 → Alt+S 현재 작업에 전달` 안내가 표시됩니다.

입력창에 `/`를 입력하면 명령과 설명이 표시됩니다. 이름 일부를 입력해 목록을 좁힐 수 있고, ↑/↓와 Tab으로 명령이나 인자 선택지를 탐색할 수 있습니다. 선택한 명령의 입력 항목에는 용도와 입력 형식이 함께 표시됩니다. 여러 항목을 받는 `/task`에서는 Space로 작업을 체크하고 Enter로 제출합니다. `/stop`과 `/mode`는 한 항목을 선택합니다. 명령과 인자를 직접 입력하는 방식도 지원합니다.

모델은 기존 ID로 지정하거나 필드별로 입력할 수 있습니다. 예를 들어 `/model Provider: claude Model-Group: opus Model: 5.5`는 `/model claude-opus-5-5`와 같습니다. 입력창 아래에 제안이 표시되면 Tab으로 채울 수 있습니다. 현재 모델과 `/models`에서 조회한 목록을 후보로 사용하며, 모델 변경 시에만 기존 접근 검증을 실행합니다.

여러 줄 프롬프트에서는 ↑/↓로 화면에 보이는 줄 사이를 이동합니다. 화면 폭 때문에 자동으로 접힌 줄도 포함합니다. 대기 요청이 있으면 입력창 바로 위에 요청 목록과 대기 건수가 표시됩니다. **Alt+Q**로 목록에 들어가 **↑/↓**로 이동하고 **Enter**로 선택한 요청만 회수합니다. 실행 중인 턴에 해당 요청을 보내려면 선택 상태에서 **Alt+S**를 누릅니다. Steer를 접수하지 못하면 대기열과 초안을 유지합니다. **Esc**로 목록을 닫습니다. 회수한 요청은 자리를 예약한 채 편집합니다. 평소 전송 키를 누르면 수정본이 그 자리에 대기열로 접수되고, 기존 초안과 커서가 자동으로 복원됩니다. 복원한 초안은 직접 전송하기 전까지 입력창에만 남습니다. 중단 후 전송 키를 사용하면 현재 실행 중인 요청에 중단을 요청하지만, 수정한 요청의 대기열 위치는 유지합니다. 편집 중 **Esc**를 누르면 원래 요청을 그 자리에 돌려놓고 기존 초안으로 돌아갑니다. 앞선 요청은 계속 실행되며, 실행 순서가 편집 중인 요청에 도달하면 기다립니다. 빈 입력창에서 ↑를 누르면 대기열의 마지막 요청을 바로 회수합니다. 자동으로 전송되지는 않습니다. 대기 요청이 없으면 같은 작업 폴더에서 보낸 이전 프롬프트를 불러옵니다. 최근 최대 100개(폴더당 최대 1 MiB)를 `CVP_HOME`의 `prompt-history/`에 일반 텍스트 JSON으로 저장하므로 재실행 후에도 불러올 수 있습니다. 슬래시 명령과 승인 답변은 기록에 포함하지 않습니다. 기록을 탐색하다 최신 항목 아래로 이동하면 입력창이 다시 비워집니다.

마우스 휠이나 PgUp/PgDn으로 대화 기록을 볼 수 있습니다. Windows Terminal에서는 Shift를 누른 채 드래그해 보이는 텍스트를 선택하고 Ctrl+Shift+C로 복사합니다. 기본 키 설정이라면 텍스트를 선택한 상태에서 Ctrl+C로도 복사할 수 있습니다. 선택 없이 Ctrl+C를 누르면 CVP에서 실행 중인 요청이 중단될 수 있습니다.

#### 작업 모드

처음 실행할 때는 기존 화면이 기본입니다. 마지막으로 고른 화면 모드는 다음 실행에도 적용됩니다. 대화형 터미널에서 `/ui`를 입력하면 작업 모드와 메뉴가 열립니다. 작업 모드에서 **Alt+M**으로 메뉴를 열고, ↑/↓로 항목을 고른 뒤 Enter로 선택합니다. Esc로 이전 화면에 돌아가고, `/ui`를 다시 실행하거나 메뉴의 **기존 화면 모드로 돌아가기**를 선택하면 원래 화면으로 돌아갑니다.

- **대기 요청**에서는 내용을 확인하고, Enter로 대기열에서 꺼내 입력창에서 편집하거나 Delete로 빼낼 수 있습니다. 꺼낸 요청을 보내려면 평소 전송 키를 다시 누릅니다.
- **프롬프트 기록 검색**은 메뉴 또는 Ctrl+R로 엽니다. 검색어를 입력한 뒤 항목을 고르면 초안으로 불러옵니다. 현재 초안이 있으면 임시 보관됩니다. 메뉴에서 초안을 직접 보관하고 복구할 수도 있습니다. 임시 보관은 이번 실행 동안 유지됩니다.
- **모델 선택**은 메뉴, Alt+P 또는 `/model`로 엽니다. `/model`은 기존 화면에서도 같은 선택창을 엽니다. 현재 모델과 이번 실행에서 최근 전환에 성공한 모델을 먼저 표시합니다. 목록 조회 후 선택한 모델만 기존 호출 검증을 거칩니다. 작업 중 고르면 기존 대기열 순서에 따라 전환을 시도하며 작성 중인 초안은 유지됩니다. `/model <id>`와 구조화 입력도 사용할 수 있습니다.
- **상태**는 기존 화면과 동일하게 한 줄 요약으로 시작합니다. 메뉴나 `/status`로 상세 패널을 열거나 닫을 수 있습니다. **대화 기록 크게 보기**에서는 최근 출력 버퍼를 화면 폭 전체로 읽을 수 있으며, ↑/↓·PgUp/PgDn·휠로 이동합니다.

기본 키 동작은 다음과 같습니다.

| 키 | 동작 |
|---|---|
| Enter | 일반 전송. 작업 중이면 대기열에 추가 |
| Ctrl+Enter | 작업 중에는 Steer, 대기 중에는 일반 전송 |
| Shift+Enter | 줄바꿈 |
| Ctrl+C | 현재 작업 중단 |

실행 중인 요청에 중단 없이 지시를 보태려면 입력창에 지시를 쓰고 **Ctrl+Enter**를 누릅니다. **Alt+S**도 Steer에 사용할 수 있습니다. 작업 중 Steer를 받을 수 없으면 이유를 표시하고 초안을 유지합니다. 대기열 전송과 중단 후 전송은 각각 설정된 키로 사용할 수 있습니다. 승인 질문이나 작업 메뉴가 열려 있으면 닫은 뒤 사용합니다.

대기열에 들어간 요청은 **[다음 턴 대기 중]**, Steer를 보낸 요청은 **[현재 턴 반영 대기]**가 지시 앞에 표시됩니다. 이후 SDK가 반환한 요청 ID에 맞춰 같은 줄의 상태를 바꿉니다.

| 표시 | 의미 |
|---|---|
| **[읽음 · 같은 턴]** | 추가 지시와 원래 요청이 하나의 턴 결과에 포함됐습니다. 예를 들어 도구 실행이 끝난 뒤 이어지는 모델 호출에서 지시가 전달될 수 있습니다. |
| **[읽음 · 후속 턴]** | 원래 요청이 먼저 끝나고 추가 지시는 별도 턴에서 처리됐습니다. 도구를 호출하지 않고 원래 응답을 마친 경우가 이에 해당할 수 있습니다. |

결과를 확인하지 못하면 **[처리 미확인]**으로 바뀝니다. 이 경우에도 세션은 종료되지 않고 다음 요청을 계속 보낼 수 있으며, 뒤늦게 처리 결과가 오면 **[읽음 · 후속 턴]**으로 바뀝니다. 세션이 끊겨 전달되지 않은 지시는 **[전달 실패]**로 구분합니다. 라벨은 로컬 화면에만 표시되며 SDK에 전송하는 본문이나 모델 대화 기록에 추가되지 않습니다. 읽음은 SDK 결과에서 처리한 턴을 확인했다는 뜻입니다. 지시가 어떻게 반영됐는지는 응답을 확인하세요.

기본 키 배치는 **Enter 전송, Shift+Enter 줄바꿈, Esc 현재 작업 중단**입니다. 작업 중 Enter는 작업을 중단하지 않고 요청을 대기열에 추가하며, 대기 요청은 입력창 바로 위에 표시됩니다. 빈 입력창에서 ↑를 누르면 마지막 대기 요청을 회수해 수정하고 Enter로 다시 대기열에 넣습니다(Alt+Q로 목록에서 선택). Esc는 열려 있는 메뉴·명령 목록·대기 요청 편집을 먼저 닫고, 그 외에는 실행 중인 작업만 중단합니다. 초안과 대기 요청은 유지되고 대기 요청은 이어서 실행됩니다. 승인 질문 중에는 Esc가 동작하지 않습니다.

중단 후 전송은 기본 키에 없는 별도 동작입니다. `interruptKey`(아래)나 `interrupt` 동작을 직접 지정한 키로만 실행됩니다.

이전 키 배치(Enter 줄바꿈, Ctrl+Enter 전송, Shift+Enter 중단 후 전송, Esc 중단 없음)는 `cvp config set keymap legacy` 또는 실행 중 `/config set keymap legacy`로 복구합니다. `keymap`은 개별 키 설정이 없는 키의 기본값만 바꾸므로 `enterAction` 등을 따로 저장했다면 그 값이 우선합니다.

작업 중에도 입력창을 사용할 수 있고 전송 대기 수를 확인합니다. 끼어들기는 중단 응답을 기다린 뒤 우선 실행하며 이미 수행된 파일 수정·명령의 효과를 되돌리지는 않습니다. 키 동작은 설정으로 바꿀 수 있습니다. `newline`은 줄바꿈, `queue`는 대기열 전송, `interrupt`는 중단 후 우선 전송, `steer`는 작업 중 지시 추가(대기 중 일반 전송)입니다.

```powershell
cvp config set enterAction queue
cvp config set ctrlEnterAction steer
cvp config set shiftEnterAction newline
cvp config set slashEnterSubmit true
```

`slashEnterSubmit false`로 설정하면 슬래시 명령에도 Enter의 지정 동작을 적용합니다. 전송할 수 있도록 Enter 계열 키 중 적어도 하나는 `queue`, `interrupt`, `steer` 중 하나여야 합니다. 변경은 다음 실행부터 적용하며 `cvp config unset <설정키>`로 각 기본값을 복원합니다.

CVP 실행 중에는 `/config` 또는 `/setting`으로 현재 입력 설정과 허용 값을 확인합니다. 예를 들어 `/config set ctrlEnterAction steer` 또는 `/config set steerEnabled false`로 저장한 설정은 즉시 적용됩니다. `/config ` 뒤에서 Tab을 누르면 `set` → 설정 항목 → 허용 값 순서로 자동완성하며, ↑↓로 후보를 고를 수 있습니다. `keymap`, Enter 계열 동작, `slashEnterSubmit`, `steerEnabled`, `interruptKey`, `turnDetails`를 실행 중에 바꿀 수 있습니다. `steerEnabled=false`이면 Alt+S로 지시를 보내지 않고, Ctrl+Enter는 일반 전송(작업 중이면 대기열)으로 동작합니다. 다시 켜면 저장된 Ctrl+Enter 동작이 적용됩니다.

Windows Terminal 세션에서는 시작할 때 키보드 확장 모드를 바로 켜서 Enter, Ctrl+Enter, Shift+Enter를 구분합니다. 다른 터미널에서는 지원 여부를 자동 감지합니다. 이전에 Enter 계열 키 설정을 저장했다면 위의 명령으로 새 배치를 적용할 수 있습니다.

터미널이 Shift+Enter를 구분하지 못하거나 다른 끼어들기 키를 쓰고 싶으면 추가 키를 지정할 수 있습니다. Ctrl+Enter는 기존 설정대로 동작합니다.

```powershell
cvp config set interruptKey ctrl+g
```

`ctrl+k` 또는 `ctrl+u`도 선택할 수 있습니다. 다음 실행부터 적용되며, `cvp config unset interruptKey`로 추가 키를 해제합니다. 승인 질문 중에는 이 키로 전송할 수 없습니다.

Bracketed Paste를 지원하는 터미널에서는 여러 줄 붙여넣기를 하나의 입력으로 모으고 자동 전송하지 않습니다. Ctrl+Enter·Shift+Enter 구분은 터미널 지원과 키 설정에 달려 있습니다. Ctrl+J는 Ctrl+Enter 대체 입력입니다. 승인·확인 질문은 Enter로 답하며 일반 프롬프트 초안과 분리합니다. 파이프 입력에서는 줄 끝의 `\`로 여러 줄을 연결하는 기존 동작을 유지합니다. 실행 중 Ctrl+C는 현재 턴을 중단하고, 대기 중 Ctrl+C 두 번 또는 Ctrl+D는 종료합니다.

응답은 실시간으로 스트리밍되며 Markdown은 완결된 블록 단위로 렌더링합니다. 대화형 화면은 텍스트로 표시하고, 일반 출력에서는 코드 구문 강조를 적용합니다(`--raw`이면 원문 그대로).

## 인증과 CVP 검증

- 인증은 `ANTHROPIC_API_KEY`(Console API 키)만 사용합니다. 키는 코드에 하드코딩하지 않습니다.
- Claude 구독(claude.ai) 로그인과 섞이지 않도록:
  - `sk-ant-oat…`(구독 OAuth 토큰), `sk-ant-admin…`(Admin 키)는 거부합니다.
  - Agent SDK 런타임에 `CLAUDE_CONFIG_DIR=~/.cvp/agent`를 지정해 사용자의 `~/.claude`(구독 자격 증명, 설정, 훅, apiKeyHelper)를 읽지 않습니다. `settingSources: []`도 함께 지정합니다.
  - `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, Bedrock/Vertex/Foundry 전환 변수를 SDK 환경에서 제거합니다.
  - 세션 시작 시 SDK가 보고한 `apiKeySource`가 `ANTHROPIC_API_KEY`가 아니면 세션을 중단합니다.
- `cvp verify`가 하는 확인:
  1. 키 형식 확인
  2. `GET /v1/models`(과금 없음)로 키 유효성과 응답 헤더 `anthropic-organization-id` 확인
  3. `CVP_EXPECTED_ORG_ID`를 설정했다면 조직 ID 대조
  4. 대상 모델에 대해 목록 조회와 **실제 Messages API 호출**(최대 64 출력 토큰)
- **한계:** 어떤 키가 CVP 승인 조직의 것인지 직접 알려 주는 공식 API는 없습니다. CLI가 확인할 수 있는 것은 조직 ID 대조와 해당 모델을 실제로 호출할 수 있는지 여부뿐입니다. CVP 승인이 모든 모델 접근을 보장하지 않으므로, 목록에 보이는 모델(`cvp models`)과 실제로 호출 가능한 모델(`--verify`)을 구분해 표시합니다.
- 모델 접근 실패(401/403/404/429, 크레딧 부족)는 이유와 함께 표시하며, 사용자 동의 없이 다른 모델로 자동 전환하지 않습니다(`fallbackModel` 미사용).

## 비용과 크레딧

- 크레딧은 SDK가 고르는 것이 아니라, 해당 API 키가 속한 **Console 조직의 과금 설정**에 따라 적용됩니다. Claude 요금제에서 지급되는 월간 API 크레딧을 쓰려면 그 크레딧이 들어 있는 Console 조직의 키를 사용하세요.
- 요청별 입력·출력·캐시 토큰은 스트림 이벤트(`message_start` / `message_delta`)로 집계합니다. 모델별 비용은 SDK 결과의 `modelUsage[*].costUSD`와 `total_cost_usd`(SDK 내장 정가표 기반 추정치)를 사용합니다.
- SDK 가격표에 없는 모델(`costBasis: unknown`)은 `~/.cvp/config.json`의 `pricing`에 단가를 넣었을 때만 추정하고, 단가가 없으면 임의로 계산하지 않습니다.
  ```json
  { "pricing": { "<model-id>": { "input": 4, "output": 20 } } }
  ```
- 예산 적용(이중):
  1. 세션 누적 예상 비용이 한도 이상이면 CLI가 **다음 요청을 보내기 전에** 막습니다.
  2. SDK `maxBudgetUsd`(남은 한도)로 진행 중인 턴도 제한합니다.
- 한도에 도달하면 차단 메시지와 함께 복구 방법을 안내합니다. 대화 중에는 `/budget`으로 현재 예산을 확인하고 `/budget <USD>`로 이 세션의 한도만 바꿉니다(대화는 유지되며 같은 세션을 새 한도로 다시 엽니다). 기본값은 `cvp config set budget <USD>`, 한 번만 바꾸려면 `--budget <USD>`를 사용합니다. 한도 자체는 해제되지 않습니다.
- 턴이 끝나면 `─ 이번 턴 $… · 누적 $… / $한도 · 시간` 한 줄만 출력합니다. 토큰·압축·캐시 상세는 `/usage`, `/context`에서 확인하거나 `/config set turnDetails true`로 매 턴 출력합니다.
- Rate Limit, 과부하, 크레딧 부족 오류는 분류해 원인과 조치를 보여 줍니다. 재시도는 SDK의 재시도 정책을 따르며, 재시도할 때마다 화면에 표시합니다.
- 크레딧 잔액을 조회하는 공식 API가 없으므로 **잔액은 표시하지 않습니다.** Console의 Billing에서 확인하세요.

> ⚠ **CLI의 비용 제한은 실제 청구를 완벽하게 막지 못합니다.** 표시 비용은 정가표 기반 추정치이며, 할인·계약 단가·세금·서버 측 도구 비용·진행 중이던 요청 등으로 실제 청구액과 다를 수 있습니다. 한도는 요청과 요청 사이에서 확인하므로 마지막 요청 하나만큼 넘을 수 있고, 같은 키를 쓰는 다른 프로그램의 지출은 알 수 없습니다. 확실하게 막으려면 Console의 조직/워크스페이스 **Spend limit**을 설정하세요.

## 도구와 권한

모델에는 SDK 내장 파일·검색·Bash·Agent·TaskStop 도구를 제공하며, 런타임이 지원하면 PowerShell도 요청합니다. 개별 에이전트·진행도·백그라운드 조회는 아래에 설명한 MCP 도구로 제공합니다.

### 권한 모드

| 모드 | 파일 수정 (Edit/Write) | 명령 실행 (Bash/PowerShell) | 위험 명령 |
|---|---|---|---|
| `default` (기본) | 승인 요청 | 승인 요청 | 승인 요청 |
| `acceptEdits` | **자동 승인** | 승인 요청 | 승인 요청 |
| `plan` | 거부 (읽기 전용) | 거부 | 거부 |
| `bypass` | **자동 승인** | **자동 승인** | 승인 요청 (비대화형이면 거부) |
| `fullbypass` | **자동 승인 (외부 경로 포함)** | **자동 승인** | **자동 승인 (감독 확인 필요)** |
| `auto` | 대화에서 허용한 범위면 자동 승인, 금지면 거부, 그 외 승인 요청 | 같음 (안전 분류 명령만 자동 승인 대상) | 승인 요청 (비대화형이면 거부) |

모든 모드에서 작업 디렉터리 안의 읽기·검색은 자동으로 허용됩니다. `fullbypass` 외 모드에서는 작업 디렉터리 밖 파일 도구 접근을 거부합니다.

- 지정: `--permission-mode <모드>` > `CVP_PERMISSION_MODE` > `cvp config set permissionMode <모드>` > `default`
- 대화 중 변경: `/mode <모드>`, 또는 입력 대기 중 **Shift+Tab**으로 `default → acceptEdits → plan` 순환. `bypass`와 `fullbypass`는 실수로 켜지지 않도록 순환에서 빠져 있고, `/mode bypass`로 바꿀 때 한 번 더 확인합니다.
- 프롬프트 앞에 현재 모드가 표시됩니다(예: `[편집 자동승인] >`, `[계획(읽기 전용)] >`).
- `plan` 모드에서는 각 입력에 "수정·실행하지 말고 계획을 제시하라"는 안내를 덧붙여 보냅니다.
- 승인 프롬프트의 응답: `y` 허용, `n` 거부. `a`는 셸 명령이면 같은 명령을 세션 동안 허용하고, 부모의 파일 수정 승인에서는 `acceptEdits` 모드로 전환합니다. 자식 승인에서는 권한 모드를 올리는 선택지를 제공하지 않습니다. 위험 명령에는 `a`가 없습니다.
- 위험 패턴: `rm -rf`, `git push --force`, `git reset --hard`, `Remove-Item -Recurse`, `sudo`, `curl … | sh` 등
- `-p` 비대화형(stdin이 TTY가 아님)에서는 승인을 받을 수 없으므로, `default`와 `acceptEdits`에서 승인이 필요한 작업은 거부됩니다. 자동화에는 `--permission-mode bypass`를 명시하세요. 이때도 위험 명령은 거부됩니다.
- 작업 디렉터리 밖을 허용하려면 `cvp config set additionalDirectories <dir1,dir2>`

**셸 명령 분류**

셸 명령은 실행 전에 구조를 분석해 세 가지로 나눕니다. 따옴표·이스케이프, `;`·`&&`·`|`·서브셸, 명령 치환, 리디렉션, `env`·`timeout`·`xargs` 같은 래퍼, `bash -c`·`powershell -Command` 안의 스크립트까지 풀어서 실제로 실행될 프로그램과 인자를 봅니다.

| 분류 | 예 | `bypass`에서 | `-p` 비대화형 `bypass`에서 |
|---|---|---|---|
| 안전 | `npm test`, `git status`, 작업 폴더 안 파일 조작 | 자동 승인 | 실행 |
| 확인 필요 | `python -c …`, `eval`, `$CMD`, heredoc, 작업 폴더 밖 경로·`cd ..`, `.env`·키 파일, `.git` 내부 쓰기 | 승인 요청 | 거부 |
| 위험 | `rm -rf`, `git reset --hard`, 강제 push, `curl … \| sh`, `sudo`, 디스크·게시 명령 | 승인 요청(`a` 없음) | 거부 |

구조를 끝까지 읽지 못한 명령은 안전이 아니라 "확인 필요"로 분류합니다. 승인 화면에는 분류 이유가 표시되고, 화면을 조작할 수 있는 제어 문자는 보이는 기호로 바뀝니다. 이 분류는 격리가 아닙니다. 자동 승인된 `npm test`나 `node script.js`가 내부에서 하는 일은 분석 대상이 아니므로, 신뢰하지 않는 저장소에서는 `bypass`를 쓰지 마세요.

**항상 확인하거나 막는 대상**

- 자격 증명 파일(`.env`, `.env.*`, `*.pem`, `id_rsa`, `.npmrc` 등)의 읽기·수정과 `.git` 내부 수정은 `acceptEdits`·`bypass`에서도 매번 승인을 요청하고, 비대화형에서는 거부합니다. `.env.example`은 해당하지 않습니다.
- CVP 설정 폴더(`~/.cvp`, `CVP_HOME`)는 `fullbypass`를 포함한 모든 모드에서 파일 도구로 읽거나 바꿀 수 없습니다.
- Glob·Grep의 패턴이 절대 경로나 `..`으로 작업 폴더 밖을 가리키면 `path`와 같은 기준으로 거부합니다.
- 모델이 실행하는 셸 명령과 MCP stdio 서버의 환경에서는 API 키를 제거합니다(SDK `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`). 런타임 자체는 기존과 같이 `ANTHROPIC_API_KEY`로 인증합니다.
- 프롬프트 기록(`~/.cvp/prompt-history`)에는 API 키 모양의 값을 가려서 저장합니다. `cvp config set promptHistory false`로 기록을 끌 수 있습니다.

**격리 수준 구분**

- *애플리케이션 수준 제한*(`fullbypass` 외 모드): `PreToolUse` 훅과 `canUseTool`이 파일 도구의 경로를 확인합니다(심볼릭 링크 해석, Windows 대소문자 구분 없음). 하지만 **셸 명령 안에서 바깥 경로에 접근하는 것까지는 막지 못합니다.** 셸 명령의 승인 여부는 선택한 권한 모드에 따라 결정됩니다.
- *SDK 샌드박스*(OS 수준, 선택): `cvp config set sandbox true`로 SDK `sandbox` 옵션을 켭니다. Linux(bubblewrap)와 macOS에서만 동작하고 **Windows는 지원하지 않습니다.** 지원되지 않는 플랫폼에서는 비활성 상태로 실행됩니다(`failIfUnavailable: false`).

### 문맥 자동 권한 (`auto`)

`auto` 모드는 사용자가 대화에서 실제로 허락한 범위 안의 파일 수정·명령 실행만 추가 질문 없이 실행합니다. 명시적으로 금지한 작업은 거부하고, 판단할 수 없으면 기존과 같은 승인 화면을 띄웁니다. 판정은 `ALLOW`·`ASK`·`DENY` 세 가지입니다.

```bash
cvp --permission-mode auto
```
```bash
cvp config set permissionClassifierModel <model-id>
```

대화 중에는 `/permissions auto`나 `/mode auto`로 켭니다. Shift+Tab 순환에는 포함되지 않습니다.

**구조: 해석과 집행 분리**

1. *문맥 해석(AI)*: 사용자 메시지가 들어올 때마다 직전 어시스턴트 발화·최근 사용자 메시지·현재 허용/금지 목록과 함께 해석 모델을 한 번 호출합니다. 해석 결과는 허용(행위·경로·명령·목적·제약·범위 once/turn/session·만료), 금지, 철회, 금지 해제를 담은 JSON입니다.
2. *결정적 검증*: 해석 결과는 그대로 믿지 않습니다. 근거 문구가 사용자 메시지 원문에 그대로 있어야 하고, "응"·"해도 돼"·"전부 진행해" 같은 동의 표현은 직전 어시스턴트 발화에서 인용한 제안(`refers_to`)이 실제로 있을 때만 그 제안 범위로 인정합니다. 동의만으로는 삭제·설치·원격 Git·네트워크·프로세스 종료 같은 고위험 행위를 허용하지 않고, 고위험 행위를 명시적으로 허용할 때도 그 행위를 가리키는 문구가 필요합니다. "하지 마"·"멈춰" 같은 문구를 근거로 한 허용은 버립니다.
3. *집행 엔진*: 도구 요청을 행위(읽기·수정·삭제·테스트·빌드·실행·설치·로컬/원격 Git·네트워크·프로세스)로 분해해 각 행위가 활성 허용의 범위에 드는지 확인합니다. 금지는 허용보다 우선합니다.

**AI가 넘을 수 없는 기존 정책**

- 작업 디렉터리 밖·CVP 설정 폴더 접근은 기존과 같이 거부합니다.
- 위험 명령, 자격 증명 파일·`.git` 내부, 셸 분석에서 "확인 필요"로 분류된 명령(`eval`, `bash -c` 안의 해석 불가 스크립트, 작업 폴더 밖 경로 등)은 허용이 있어도 `ASK`입니다. 즉 `auto`는 `bypass`보다 넓게 허용하지 않습니다.
- 복합 명령·래퍼(`env`, `xargs`, `bash -c` 등)는 실제 실행 프로그램 단위로 나눠 모두 허용 범위에 들어야 합니다. 출력 리디렉션(`> 파일`)과 파일을 쓰는 옵션(`sort -o`, `find -fprint`, `git diff --output`, `sed`의 `w` 등)은 수정으로, `git -c`·`git grep -O`처럼 다른 프로그램을 실행할 수 있는 옵션은 실행으로 봅니다.
- 경로는 심볼릭 링크를 해석한 실제 경로와 입력한 표기 경로를 모두 봅니다. 금지는 둘 중 하나만 맞아도 적용하고, 허용은 둘 다 맞아야 자동 승인합니다.
- 해석 호출이 실패·시간 초과되거나 형식이 틀리면 다음 해석이 성공할 때까지 자동 승인을 멈춥니다. "멈춰"처럼 중단 의사가 보이면 철회로 해석되지 않더라도 그 턴이 끝날 때까지 자동 승인을 멈춥니다.
- 너무 짧은 근거 문구(예: "do")나 짧은 인용으로는 허용을 만들지 않습니다.
- 철회·금지는 해석이 끝나기 전에 실행되는 도구 요청에도 적용되도록, 판정은 진행 중인 해석을 기다린 뒤 내립니다.

**권한 근거가 될 수 없는 입력**

사용자가 직접 입력한 메시지만 근거로 씁니다. 모델 출력, 파일·웹페이지 내용, 도구 실행 결과, MCP 응답, 다른 에이전트(서브에이전트 포함)의 메시지는 해석 문맥에 "근거로 쓸 수 없는 참고 정보"로만 들어가며, 근거 문구가 사용자 메시지에 없으면 엔진이 버립니다. 사용자 메시지 안에 들어 있는 가짜 블록 태그는 무력화합니다. 인증 정보(API 키, WIF 토큰)는 해석 문맥에 넣지 않으며, 키 모양의 값은 가려서 보냅니다.

**명령어**

| 명령어 | 기능 |
|---|---|
| `/permissions` | 권한 모드 목록 |
| `/permissions auto` | 문맥 자동 권한 모드로 전환 |
| `/permissions context` | 현재 활성 허용·금지와 근거 문구 |
| `/permissions history [n]` | 최근 판정 기록 (기본 20개) |
| `/permissions explain <id>` | 요청(`r-…`)·허용(`g-…`)·금지(`p-…`)·메시지(`m-…`)의 판정 근거와 해석 결과 |
| `/permissions revoke <id>` | 허용 철회(`g-…`) 또는 금지 해제(`p-…`) |
| `/permissions reset` | 모든 허용·금지와 승인 화면에서 `a`로 허용한 명령을 철회 (판정 기록은 유지) |

자동 승인·거부 시에는 `⎿ 자동 승인 [ALLOW] <근거> · r-…` 또는 `⎿ 거부 [DENY] <근거> · r-…`를 표시합니다. `ASK`일 때 승인 화면에 문맥 판정 이유를 함께 보여 주고, `a`로 그 파일이나 그 명령(셸 분석상 안전한 명령만)을 세션 동안 허용할 수 있습니다. 이 허용도 `g-…`로 기록되어 말이나 `/permissions revoke`로 철회할 수 있습니다. 다른 모드에서 `a`로 허용한 명령은 `auto`에서 쓰지 않습니다. `-p` 비대화형에서 `ASK`는 기존처럼 거부되며, `--json` 출력에 `contextual_permissions`(허용·금지·판정·분류 비용)가 포함됩니다.

**기록과 세션 재개**

허용·금지·철회·판정은 `CVP_HOME/permissions/<세션 ID 해시>.jsonl`에 추가 전용으로 저장합니다. `auto`가 아닌 모드에서 입력한 메시지는 해석 모델을 호출하지 않고 기록만 해 두었다가(활성 허용·금지가 있을 때만 파일에 기록), `auto`로 돌아와 처음 판정하기 전에 순서대로 해석합니다. 그래서 다른 모드에서 한 철회·금지도 놓치지 않습니다. 세션을 재개하면 이 기록을 다시 읽어 활성 상태인 세션 범위 권한만 복원하고, 철회·만료된 권한이나 이전 턴 한정(`once`·`turn`) 권한은 복원하지 않습니다. 기록은 대화 내용과 별도로 저장되므로 `/compact`로 대화를 압축해도 권한은 그대로 유지됩니다.

**서브에이전트**

자식 에이전트는 부모의 문맥 권한 엔진을 그대로 공유하며 따로 바꿀 수 없습니다. 자식의 요청도 부모 대화에서 사용자가 허락한 범위 안에서만 자동 승인되고, 자식이 보낸 메시지는 권한 근거가 되지 않습니다. `auto`와 `acceptEdits`는 서로 포함 관계가 아니므로, 부모가 `auto`이면 자식은 `auto`·`default`·`plan`만 쓸 수 있습니다.

**인증과 비용**

해석 호출은 메인 세션과 같은 Agent SDK 경로와 인증(Console API 키 또는 WIF)을 그대로 사용합니다. 별도 API 키나 공급자는 필요하지 않습니다. 모델은 `permissionClassifierModel`(또는 `CVP_PERMISSION_CLASSIFIER_MODEL`)로 정하고, 미지정 시 세션 모델을 씁니다. 해석 비용은 따로 집계되어 `/usage`에 `권한 해석(auto)`로 표시되고, 세션 비용과 예산 한도에도 포함됩니다. 다른 모드에서는 해석 호출을 하지 않습니다.

**외부 승인 인터페이스**

승인 엔진은 터미널에 묶여 있지 않습니다. `ContextualPermissions.onApprovalRequest(listener)`로 등록한 외부 인터페이스(예: 원격 제어)에 `ASK` 요청이 요청 ID와 함께 전달되고, `answerApproval(requestId, 'allow' | 'deny', by)`로 답하면 터미널 질문과 경쟁해 먼저 온 답을 씁니다. 답은 해당 요청 ID에 한 번만 쓰이며 다른 요청에 재사용되지 않습니다. 원격 통신·중계 서버·웹 UI는 이 저장소에 포함되어 있지 않습니다.

**한계**

- 해석 품질은 해석 모델에 달려 있습니다. 엔진 검증은 근거 없는 허용과 고위험 확대를 막지만, 사용자 문구를 실제보다 넓게 해석한 허용(예: 경로 범위)은 막지 못할 수 있으니 `/permissions context`로 확인하세요.
- 메시지마다 해석 호출 한 번의 지연과 비용이 생깁니다.
- 자동 승인된 명령(`npm test` 등)이 내부에서 하는 일은 분석하지 않습니다. 신뢰하지 않는 저장소에서는 쓰지 마세요.
- 기록 파일은 CVP 설정 폴더에 있어 파일 도구로는 바꿀 수 없지만, 셸 명령으로는 접근할 수 있습니다. 기록에서 활성 권한을 늘리는 변조는 무시되도록(상태는 활성→종료 방향으로만 바뀜) 처리하지만 완전한 무결성 보장은 아닙니다.

## 세션

세션 기록은 SDK가 `~/.cvp/agent/projects/` 아래에 저장하고, `listSessions()`, `resume` 옵션으로 목록 조회와 재개를 합니다. 세션별 사용량 원장은 `~/.cvp/usage/<session-id>.json`에 저장됩니다.

## 원격 제어 (Remote Control)

실행 중인 `cvp` 세션을 휴대폰·태블릿·다른 PC의 브라우저에서 실시간으로 확인하고 제어합니다. 모델 호출과 명령 실행은 호스트에서만 일어나고, Relay는 종단간 암호화된 메시지만 중계합니다(API Key·WIF 자격 증명은 Relay로 가지 않습니다).

```bash
cvp --auth api-key remote-control      # 헤드리스 호스트(세션 유지·재시작 복구)
cvp --auth wif -c --remote             # 이어서 하는 대화형 세션을 원격에 연결
cvp relay serve                        # Relay + Remote Web(PWA)
cvp remote login                       # 호스트를 NS Account로 Relay에 로그인(토큰 자동 갱신)
```

운영 Relay는 NS Account에 서비스로 등록해 계정 연결(Service Account Linking)로 사용자를 확인합니다. 기기는 Web에서 NS Account로 로그인하고, 호스트는 `cvp remote login`으로 로그인합니다.

대화형 세션 안에서는 `/remote start`, `/remote status`, `/remote pair`, `/remote stop`을 씁니다. 원격에서는 프롬프트·대기열·Steer·중단·긴급 중지·도구 승인(1회 허용/거부)·작업·비용·Git diff를 다룰 수 있고, 권한 모드는 낮추기만 할 수 있습니다. 자세한 내용은 [배포 가이드](docs/remote-control/DEPLOYMENT.md)와 [프로토콜](docs/remote-control/PROTOCOL.md)을 보세요.

## 테스트

```bash
npm test          # 빌드 + 단위 테스트 + Mock API 통합 테스트
```

통합 테스트는 `test/mock-server.mjs`(테스트 전용 로컬 Mock Messages API)를 `ANTHROPIC_BASE_URL`로 지정해 실제 `cvp` 바이너리 → Claude Agent SDK → Mock API 전체 경로를 검증합니다. 실제 API 검증은 `cvp verify`로 수행합니다.

## 서브에이전트

`explorer`(코드 탐색)와 `reviewer`(코드 검토)를 Agent 도구로 호출할 수 있습니다.
예: `cvp -p "explorer 서브에이전트로 프로젝트 구조를 조사하고 결과를 기다려줘"`
또는 대화 중 "reviewer 서브에이전트로 변경 사항을 검토해줘"라고 요청하세요.

두 에이전트는 부모의 현재 모델과 설정한 effort를 사용합니다. Read/Glob/Grep/Edit/Write/Bash와
런타임이 제공하는 경우 Windows의 PowerShell도 요청하며, 부모와 같은 경로 제한·권한 승인 정책을 적용합니다.
한 번의 실행은 기본 60턴까지이며(`cvp config set subagentMaxTurns <값>`, 0은 한도 없음), 개별 에이전트 툴에서는 `background: true`로 백그라운드 실행할 수 있습니다. 원격 실행·재위임은 지원하지 않습니다.
서브에이전트 API 호출에도 비용이 발생합니다. 기본 Agent 도구의 비용은 SDK 결과에 포함되고, 개별 에이전트 툴의 비용은 완료 시 부모 원장에 합산합니다.

### 개별 에이전트 툴

`cvp --subagent-tools`로 실행하면 기존 Agent 대신 다음 MCP 툴을 모델에 직접 제공합니다.
영구 활성화: `cvp config set subagentTools true` (해제: `cvp config set subagentTools false`).

- `mcp__cvp_agents__spawn_agent`: `{ "role": "explorer", "message": "구조를 조사해줘" }` → 에이전트 ID 즉시 반환
- `mcp__cvp_agents__wait_agent`: `{ "agent_id": "<ID>", "timeout_ms": 10000 }` → 상태·결과 조회, 최대 60초 대기
- `mcp__cvp_agents__send_message`: `{ "agent_id": "<ID>", "message": "추가로 오류 처리를 확인해줘" }` → 실행이 끝나고 재개 가능한 에이전트의 대화를 재개

예: `cvp --subagent-tools -p "spawn_agent로 explorer와 reviewer를 생성하고 wait_agent로 결과를 모아줘"`
실행 중인 에이전트에는 메시지를 보낼 수 없습니다. 먼저 완료를 기다리세요.
에이전트 ID는 현재 부모 실행 안에서만 유효합니다. `--subagent-tools`의 CVP 에이전트는 동시 실행 및 세션당 생성 개수에 별도 상한을 두지 않습니다. Claude 기본 Agent 도구는 SDK의 동시 실행 설정을 따릅니다.
실행 시간 자체에는 한도가 없습니다. 응답도 도구 진행도 없는 상태가 15분(`subagentIdleSeconds`, 0은 끔) 이어질 때만 중단하고, 사용자 승인을 기다리는 시간은 세지 않습니다. `background: true` 작업에는 이 감시도 적용하지 않습니다. 턴 한도(기본 60)에 도달하거나 무응답으로 중단돼도 대화는 보존되므로 `send_message`로 같은 에이전트에 이어서 지시할 수 있습니다. 비용의 상한은 세션 예산이 맡습니다.
일반 작업은 부모 턴 완료·Ctrl+C 시 중단하며, 백그라운드 작업은 유지합니다. `/stop <id>`나 cvp 종료·`/clear`·다른 세션 재개 시에는 함께 정리합니다.
자식은 현재 부모 모델과 effort, 파일·명령 도구와 경로 제한 및 sandbox 설정을 사용합니다.

`spawn_agent`의 선택 필드 `permission_mode`로 AI가 자식 권한을 지정할 수 있습니다.
값은 `plan`, `default`, `acceptEdits`, `auto`, `bypass`, `fullbypass`이며, 미지정 시 부모의 현재 권한을 동적으로 상속합니다.
권한 순서는 `plan < default < acceptEdits < bypass < fullbypass`이고 `auto`는 `default`보다 높고 `bypass`보다 낮으며 `acceptEdits`와는 비교할 수 없습니다. 부모보다 높은 권한 요청은 생성 전에 실패합니다.
예: 부모가 `plan`일 때 `permission_mode: "acceptEdits"`는 거부됩니다.
부모가 `bypass`이면 `{ "role": "explorer", "message": "코드를 수정해줘", "permission_mode": "acceptEdits" }`처럼 낮춰 생성할 수 있습니다.
실행 중 부모 권한을 낮추면 자식도 그 상한을 따르며, `send_message`로 권한을 바꿀 수는 없습니다.

`default`는 수정·명령 승인 요청, `acceptEdits`는 수정 자동 승인·명령 승인 요청,
`plan`은 수정·명령 거부, `bypass`는 일반 수정·명령 자동 승인입니다.
`fullbypass` 외 모드의 위험 명령은 계속 승인이 필요하고, 비대화형에서 승인할 수 없는 요청은 거부됩니다.
부모와 모든 자식의 승인 질문은 하나씩 표시하며, 자식 승인에서 권한 모드를 올릴 수 없습니다.
같은 작업 디렉터리를 공유하므로 부모는 자식별 수정 파일을 나누고 같은 파일의 동시 수정을 피해야 합니다.
셸 명령 내부 경로는 기존과 같이 애플리케이션 경로 검사로 격리되지 않습니다.

서브에이전트별 예산 제한·50:50 배분·예약은 사용하지 않습니다.
부모는 전체 잔여 예산을 사용하며, 완료된 자식 비용·토큰은 부모 원장에 합산합니다.
spawn_agent/send_message/wait_agent 결과의 `remaining_budget_usd`에 남은 세션 예산,
`estimated_session_cost_usd`에 현재까지 집계한 예상 비용을 표시합니다.
진행 중 비용은 제외되므로 `budget_includes_in_flight`는 false입니다.
중단·실패로 최종 사용량을 받지 못하면 비용을 임의로 채우지 않고 `usage_complete: false`로 표시합니다.
`/status`, `/usage`, `/budget`, 상단 요약 줄과 `-p --json`에서도 남은 예산을 확인할 수 있습니다.
전체 세션 한도 도달이 확인되면 새 부모 요청과 새 자식 실행은 차단하지만,
이미 실행 중인 자식에는 예산 상한을 적용하지 않으므로 동시 실행 중 전체 한도를 넘을 수 있습니다.
남은 예산은 API 크레딧 잔액이 아닌 CLI 추정치입니다.

### fullbypass와 감독 확인

`fullbypass`는 `bypass`보다 높은 권한 모드입니다. 제공된 도구의 승인 요청을 모두 자동 수락하며,
위험 명령과 작업 디렉터리 밖 파일 읽기·수정도 포함합니다.
다음처럼 **실행마다** 24시간 감독 중임을 명시적으로 확인해야 합니다.

```powershell
cvp --permission-mode fullbypass --supervised
cvp --permission-mode fullbypass --supervised -p "작업 내용"
```

대화 중 `/mode fullbypass`로 전환할 때는 안내를 읽고 `SUPERVISED`를 입력해야 합니다.
설정 파일이나 환경변수에 fullbypass를 저장해도 실행 시 `--supervised`가 없으면 시작하지 않습니다.
프로그램은 실제 감독 여부를 감지하지 않으며 이 값은 사용자의 확인입니다. 기본 모드는 변경하지 않습니다.

부모가 fullbypass이면 자식도 상속하거나 더 낮은 모드로 생성할 수 있습니다.
부모가 bypass 이하이면 자식 fullbypass 생성은 실패하며, 부모 권한을 낮추면 자식도 즉시 제한됩니다.
이 모드가 OS 권한이나 SDK 샌드박스 제한을 해제하지는 않습니다.
API 인증, 비용·예산 한도, 입력 검증, 제공 도구 범위와 재위임 금지는 유지됩니다.

## 실행 프로필

모델·effort·권한 모드·세션 예산·작업 폴더를 이름별로 저장하고 다시 실행합니다.

```powershell
cvp profile save dev --model <model-id> --effort high --permission-mode acceptEdits --budget 5 --cwd "C:\Projects\app"
cvp profile list
cvp profile show dev
cvp profile run dev
cvp profile run dev -p "현재 코드를 분석해줘" --json
cvp profile run dev --model <other-model-id> --cwd "C:\Projects\other"
cvp profile delete dev
```

`save`는 현재 유효한 실행 설정을 저장하며 같은 이름은 갱신합니다.
프로필 실행 시 우선순위는 명령행 옵션 > 프로필에 저장된 값 > 환경변수 > 기본 설정 파일입니다.
작업 폴더를 선택한 뒤 그 폴더의 `.env`를 읽습니다.
파일은 `CVP_HOME`(기본 `~/.cvp`)/profiles/ 아래에 저장되며 API 키와 감독 확인은 저장하지 않습니다.
프로필 자체는 읽기 전에 원래 환경의 `CVP_HOME`에서 찾습니다.
`fullbypass` 프로필도 실행할 때마다 `cvp profile run <name> --supervised`로 감독을 확인해야 합니다.
권한이 높은 프로필을 저장해도 기본 권한 모드는 바뀌지 않습니다.

## 압축·컨텍스트·캐시 상태

자동 압축 설정이나 발동 시점을 변경하지 않고 SDK가 제공하는 상태를 표시합니다.
응답 완료 안내, `/status`, `/usage`, `/context`에서 AutoCompact 켜짐/꺼짐, 압축 중/최근 결과,
현재 컨텍스트와 자동 압축 임계까지의 **예상 여유 토큰**을 확인합니다.
`/autocompact`는 조회 전용이며 설정을 바꾸지 않습니다. 조회할 수 없으면 미확인으로 표시합니다.
컨텍스트는 부모 세션 범위이며 자식의 누적 사용 토큰을 더하지 않습니다.

`/cache`는 마지막 부모 API 요청이 보고한 cache-read/cache-write 토큰을 실측으로,
재사용 가능성과 남은 TTL은 **추정**으로 구분합니다. 읽기 비율은 read / (비캐시 입력 + read + write)입니다.
TTL 메타데이터가 없으면 기본 5분을 가정하고, 실측 1시간 캐시 쓰기만 확인됐을 때만 1시간으로 계산합니다.
혼합 TTL은 보수적으로 5분을 사용하며, 시간 기준은 해당 부모 턴의 전송 시작 시각입니다.
모델 전환·압축 후에는 캐시 재사용 추정을 무효화합니다. 다음 요청의 캐시 적중을 보장하지 않습니다.

SDK의 `getContextUsage({ detail: "summary" })`로 로컬 추정치를 읽으며, 표시를 위한 추가 모델 호출이나
토큰 카운트 API 호출을 하지 않습니다. 일정 시간 안에 조회되지 않으면 미확인 처리하고 해당 세션에서 재조회를 중단합니다.
[SDK 컨텍스트 조회 문서](https://code.claude.com/docs/en/agent-sdk/typescript#sdkcontrolgetcontextusageresponse),
[캐시 TTL 문서](https://platform.claude.com/docs/en/build-with-claude/prompt-caching).

### 수동 압축

대화를 시작하거나 기존 세션을 재개한 뒤 다음 명령을 입력합니다. 앞에 점은 붙이지 않습니다.

```text
/compact
/compact 핵심 결정, 변경 파일, 미완료 작업을 보존해줘
```

현재 세션에서 SDK의 내장 압축을 실행하며 세션을 초기화하지 않습니다.
실제 compact_boundary 이벤트를 받은 경우에만 완료로 표시하고, 대화가 부족하거나 실패하면 SDK의 이유를 보여줍니다.
요약 API 호출 비용은 세션 사용량에 반영됩니다. 입력은 슬래시 명령 전송 설정을 따릅니다.

## 백그라운드 작업

cvp가 실행 중인 동안 명령과 개별 서브에이전트를 백그라운드로 돌릴 수 있습니다.
부모가 다른 응답을 수행하거나 입력을 기다리는 동안 계속 실행됩니다. 완료 알림을 처리하는 모델 응답이 발생하면 해당 API 비용도 세션에 집계합니다.

- 명령: 모델이 Bash의 `run_in_background: true`를 사용합니다. Windows PowerShell 명령은 Bash에서 `powershell.exe -NoProfile -Command "..."`를 호출할 수 있습니다. 현재 권한 모드의 명령 승인 정책을 그대로 적용합니다.
- 서브에이전트: `cvp --subagent-tools`에서 `spawn_agent`에 `background: true`를 지정합니다.
- 조회·중단 툴: `mcp__cvp_agents__list_tasks`, `task_status`, `stop_task`를 제공합니다.
- 사용자 명령: `/tasks`, `/task <id> [id ...]`, `/stop <id>`.

예를 들어 "테스트를 백그라운드로 실행하고 결과를 알려줘" 또는 "탐색 에이전트를 백그라운드로 띄워줘"라고 요청합니다.
에이전트 생성 인자 예시는 다음과 같습니다.

```json
{"role":"explorer","message":"프로젝트 구조 조사","permission_mode":"plan","background":true}
```

완료·실패·중단 상태와 에이전트 결과를 조회할 수 있습니다. 명령 출력 파일이 SDK에서 알려진 뒤에는
마지막 32 KiB까지 표시하며, 결과 알림이 아직 도착하지 않으면 출력이 없을 수 있습니다.
알려진 현재 세션 ID만 조회·중단하며 임의 파일 경로를 출력 조회 인자로 받지 않습니다.

`cvp` 종료, `/clear`, 다른 세션 재개 시에는 작업을 중단합니다. `-p`는 한 번 응답한 뒤 종료하므로
남아 있는 백그라운드 작업을 정리한 상태로 결과를 반환합니다. 터미널을 닫아도 계속 실행하는 데몬 기능은 아닙니다.
백그라운드 에이전트에도 기존 권한 상한과 전체 세션 예산의 집계 방식이 적용됩니다.
실행 중인 비용은 아직 집계되지 않을 수 있고, 이미 실행 중인 자식은 세션 한도를 넘을 수 있습니다.

## 에이전트 todo list

모델에 `mcp__cvp_progress__update_todos`와 `get_todos` 툴을 제공합니다.
에이전트는 여러 단계 작업에서 스스로 목록을 작성하고 다음 상태로 갱신하도록 안내받습니다.

- `pending`: 대기 `[ ]`
- `in_progress`: 진행 중 `[>]`
- `completed`: 완료 `[x]`

목록이 바뀌면 사용자에게 해당 에이전트의 `완료 수/전체 수`와 항목을 표시합니다.
언제든 `/todos`로 부모와 개별 에이전트의 목록을 확인할 수 있습니다.
예: "할 일을 목록으로 만든 뒤 하나씩 진행하면서 상태를 갱신해줘".

부모와 개별 MCP 서브에이전트는 자기 목록만 수정하고, 부모는 전체 진행도를 읽을 수 있습니다. SDK 기본 Agent 도구로 생성한 자식에는 이 MCP 진행도 도구를 제공하지 않습니다.
목록은 `CVP_HOME`(기본 `~/.cvp`)/todos/<session-id>.json에 저장하며 같은 세션 재개 시 복원합니다.
완료 상태는 모델의 보고이며 자동 테스트나 외부 검증의 성공을 보장하지 않습니다.
`-p --json` 결과에도 `runtime_status`, `todos`, `background_tasks`를 포함합니다.

## 외부 MCP 서버

서버는 사용자별 `CVP_HOME`(기본 `~/.cvp`)/mcp.json에 등록되며, 다음 CVP 세션에서 연결합니다.

```powershell
cvp mcp add docs http https://example.com/mcp
cvp mcp add local stdio node C:\tools\mcp-server.mjs --read-only
cvp mcp list
cvp mcp remove local
```

`list`는 등록된 서버 이름과 전송 방식을 표시합니다. 외부 도구는 메인 세션에서만 사용하며, 각 호출에 대화형 승인이 필요합니다. `plan` 모드와 비대화형 실행(`-p`)에서는 호출을 거부합니다. STDIO 서버는 세션 시작 시 로컬 프로그램을 실행하므로 신뢰하는 명령만 등록하세요.

인증이 필요한 HTTP 서버에는 헤더마다 환경변수 이름을 연결하세요. 아래 명령은 현재 셸에 `DOCS_MCP_TOKEN`이 설정되어 있고 값에 `Bearer ` 접두사가 포함되어 있다고 가정합니다.

```powershell
cvp mcp header-env docs Authorization DOCS_MCP_TOKEN
cvp
```

다른 헤더를 추가하려면 같은 명령에 다른 헤더 이름을 지정하세요. 설정 파일에는 환경변수 이름만 저장하며, 값은 CVP 실행 시 읽습니다. 값이 없거나 올바른 HTTP 헤더 값이 아니면 오류를 표시합니다. 인증 헤더는 HTTPS와 로컬 테스트용 루프백 HTTP에서 사용할 수 있습니다.

### 공개 HTTPS 인증 통합 테스트

OpenSSH 클라이언트(`ssh`)와 Pinggy로 나가는 SSH 연결(TCP 443)이 필요합니다. 아래 명령은 저장소 루트에서 실행하세요.

```powershell
npm ci
npm run build
node test/mcp-public-https.mjs
```

스크립트가 Pinggy에 임시 공개 HTTPS 터널을 열고, 별도 CVP 설정에 테스트 서버를 등록합니다. 인증 없는 요청이 HTTP 401로 거부되는지, 임시 환경변수 헤더 두 개로 인증한 뒤 도구 목록 조회와 승인된 호출이 성공하는지 검사합니다. 모델 응답은 로컬 모의 API가 제공하므로 Anthropic API 키나 Pinggy 계정이 필요하지 않습니다. 실행이 끝나면 터널과 테스트 설정을 정리합니다. 외부 네트워크에 의존하므로 일반 `npm test`에서는 실행하지 않습니다.


### Anthropic WIF로 모델 조회 및 검증

인증 방식은 `--auth`, 셸 환경변수 `CVP_AUTH_MODE`, `cvp config set authMode <mode>` 순으로 결정하며 기본값은 `api-key`입니다. 선택한 인증이 실패하면 명령이 오류로 종료됩니다.

WIF를 사용하려면 Claude Console에서 서비스 계정과 federation rule을 구성한 뒤 셸 환경에 `ANTHROPIC_ORGANIZATION_ID`, `ANTHROPIC_FEDERATION_RULE_ID`, `ANTHROPIC_IDENTITY_TOKEN_FILE`을 설정하세요. Rule에 따라 `ANTHROPIC_WORKSPACE_ID`와 `ANTHROPIC_SERVICE_ACCOUNT_ID`도 설정할 수 있습니다. JWT 파일 경로는 절대 경로를 사용하고 파일 읽기 권한은 실행 사용자로 제한하세요. JWT에 `jti`가 있으면 각 교환 전에 토큰 공급자가 새 JWT를 준비해야 합니다.

```powershell
cvp --auth wif auth status
cvp --auth wif models
cvp --auth wif verify <model-id>
```

`auth status`는 로컬 설정을 표시하고 `verify`는 Claude API에 요청해 검증합니다. 로컬 GCP WIF로 대화형 세션을 열려면 아래 로컬 GCP 로그인 절차를 따르세요. 단일 프롬프트(-p)는 Console API 키로 실행할 수 있습니다. [Anthropic WIF 문서](https://platform.claude.com/docs/en/manage-claude/workload-identity-federation)

GitHub-hosted Actions에서는 `id-token: write` 권한과 `CVP_WIF_PROVIDER=github-actions`를 설정하세요. CVP가 runner의 OIDC 엔드포인트에서 audience가 `https://api.anthropic.com`인 JWT를 교환할 때마다 새로 요청합니다. 이 방식에서는 JWT 파일 설정을 생략할 수 있습니다. [GitHub Actions용 Anthropic WIF 가이드](https://platform.claude.com/docs/en/manage-claude/wif-providers/github-actions)

#### 로컬 GCP 로그인

관리자가 IAM Service Account Credentials API를 활성화하고 사용자에게 대상 Google 서비스 계정의 `roles/iam.serviceAccountOpenIdTokenCreator` 권한을 부여해야 합니다. Anthropic federation rule에는 Google issuer `https://accounts.google.com`, audience `https://api.anthropic.com`, 대상 서비스 계정의 정확한 숫자 subject와 이메일을 지정하세요. [Google ID 토큰 가이드](https://docs.cloud.google.com/docs/authentication/get-id-token) · [Anthropic GCP WIF 가이드](https://platform.claude.com/docs/en/manage-claude/wif-providers/gcp)

```powershell
$env:CVP_AUTH_MODE = 'wif'
$env:CVP_WIF_PROVIDER = 'gcp'
$env:CVP_GCP_SERVICE_ACCOUNT = 'cvp@your-project.iam.gserviceaccount.com'
$env:ANTHROPIC_ORGANIZATION_ID = '<조직 UUID>'
$env:ANTHROPIC_FEDERATION_RULE_ID = '<fdrl_...>'
cvp auth login
cvp models
cvp verify <model-id>
```

`gcloud`가 PATH에 있으면 `cvp auth login`이 Google 로그인 화면을 열고 로그인 직후 Anthropic 인증까지 확인합니다. 이후 CVP는 각 교환에 필요한 서비스 계정 ID 토큰을 Google IAM API에서 직접 발급받습니다. `cvp auth refresh`는 기존 Google 로그인으로 새 토큰을 교환하고 모델 목록 접근을 확인합니다. 사용자가 JWT를 준비할 필요는 없습니다.

대화형 세션은 `cvp --auth wif`로 열 수 있습니다. `cvp --auth wif sessions`로 이전 WIF 세션을 확인하고 `cvp --auth wif --resume <id>`로 이어가세요. CVP는 Agent SDK에 전달할 ID 토큰을 CVP 홈 아래 임시 디렉터리에서 자동 갱신하고 세션이 정상 종료되면 디렉터리를 정리합니다.
