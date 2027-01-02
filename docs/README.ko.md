# MergeCue

**한국어** · [English](../README.md) · [日本語](README.ja.md)

**함께 병합할 때만 import 오류가 나는 PR 조합을 찾고, 장애가 시작된 버전을 배포 이력과 대조합니다.**

[![CI](https://github.com/jinseokim-a/mergecue/actions/workflows/ci.yml/badge.svg)](https://github.com/jinseokim-a/mergecue/actions/workflows/ci.yml)
[![MIT 라이선스](https://img.shields.io/badge/license-MIT-176045)](../LICENSE)

[PR 검사 데모](https://jinseokim-a.github.io/mergecue/) · [장애 대응 데모](https://jinseokim-a.github.io/mergecue/incidents.html) · [다운로드](https://github.com/jinseokim-a/mergecue/releases/latest)

> **AI 도구 없이도 MergeCue를 사용할 수 있습니다.** PR 검사, 병합 조합 추천, 배포 이력 조회, 장애 감시, 보고서 생성에는 AI API 키나 구독이 필요 없습니다. `repair` 또는 `watch --auto-repair`로 새 코드 수정안을 자동 생성할 때만 AI를 사용합니다.

- **병합 전**에는 GitHub 풀 리퀘스트(PR)나 로컬 커밋을 조합해 JavaScript와 TypeScript의 import 오류를 추적하고, 보류할 PR을 제안합니다. Git 객체를 직접 읽으므로 브랜치를 전환하거나 프로젝트 코드를 실행하지 않습니다.
- **배포 후**에는 HTTP 상태를 주기적으로 점검하고 장애 발생 시점과 배포 이력을 대조합니다. 결과는 로컬 대시보드나 오프라인 보고서에서 확인할 수 있습니다.

[![세 PR을 함께 병합하면 index.mjs가 두 곳에서 format을 내보내 청구서의 import가 모호해집니다. 보고서에는 두 PR을 유지할 수 있는 세 가지 대안이 표시됩니다.](demo.png)](https://jinseokim-a.github.io/mergecue/)

## 빠른 시작

위 두 데모는 설치나 가입 없이 브라우저에서 열 수 있습니다. 터미널에서 사용하려면 Linux 또는 macOS에 **Node.js 22.13 이상**과 **Git 2.43 이상**이 필요합니다.

원하는 예제의 명령을 실행하고 생성된 HTML 파일을 브라우저에서 여세요. 장애 대응 데모는 모의 응답과 미리 저장한 수정안을 사용합니다. 두 데모 모두 AI를 호출하지 않습니다.

```sh
npx --yes github:jinseokim-a/mergecue#v0.4.0 demo --html demo.html
npx --yes github:jinseokim-a/mergecue#v0.4.0 demo --incident --html incident.html
```

계속 사용하려면 [mergecue-0.4.0.tgz](https://github.com/jinseokim-a/mergecue/releases/download/v0.4.0/mergecue-0.4.0.tgz)를 내려받고 **다운로드한 폴더에서** 다음 명령을 실행하세요. 설치 파일에 분석기와 필요한 패키지가 들어 있어 오프라인으로 설치할 수 있습니다.

```sh
npm install --global --offline --ignore-scripts ./mergecue-0.4.0.tgz
mergecue --version
mergecue demo
mergecue demo --fixed
```

## 배포 후 장애 감지

[장애 대응 데모](https://jinseokim-a.github.io/mergecue/incidents.html)에서 **Inspect the fix**를 누르면 HTTP 503이 세 번 발생한 뒤 검증한 수정안이 보입니다. **Check recovery**를 누르면 정상 응답이 두 번 들어와 장애가 종료되는 과정을 볼 수 있습니다. 패치 검증에 성공해도 서비스가 복구될 때까지 장애는 열린 상태로 유지됩니다.

### 서비스 감시하기

평소 쓰는 방식으로 배포를 마친 뒤 `deploy`로 해당 버전과 커밋을 기록하세요. 아래 예제의 `HEAD`는 실제 배포한 커밋으로, URL은 운영하는 서비스의 상태 확인 주소로 바꾸세요.

```sh
mergecue deploy --service invoices --env production --repo . --ref HEAD --version v1.4.1
mergecue watch --service invoices --env production --url http://127.0.0.1:8080/health --port 0
```

`watch`가 출력한 주소를 열면 로컬 대시보드가 보입니다. 기본 설정에서는 점검을 마치고 5초 뒤에 다음 요청을 보냅니다. 응답 제한 시간은 3초입니다. HTTP 2xx만 정상으로 처리합니다. 3회 연속 실패하면 장애를 열고 2회 연속 성공하면 종료합니다. 응답 본문은 저장하지 않습니다. 터미널에서 Ctrl+C로 감시를 멈추거나 `--checks 12`처럼 횟수를 정할 수 있습니다.

다른 터미널에서 같은 서비스와 환경을 지정하면 보고서를 파일로 저장할 수 있습니다.

```sh
mergecue report --service invoices --env production --html service-report.html
```

GitHub에 기록된 성공한 배포도 가져올 수 있습니다. 다음 예제는 MergeCue의 GitHub Pages 배포 이력을 읽습니다. 직접 적용할 때는 해당 저장소에 등록된 환경 이름을 쓰세요.

```sh
mergecue deploy --service mergecue --env github-pages --github jinseokim-a/mergecue --limit 10
```

### AI로 코드 수정안 생성하기 (선택 사항)

새 수정안을 만들 때는 [호환 어댑터](incidents.md#adapter-protocol)의 실행 파일 절대 경로를 `--ai-command`로 지정하거나 `MERGECUE_AI_COMMAND` 환경 변수에 설정하세요. 두 값을 모두 지정하면 명령행 옵션이 우선합니다. MergeCue는 제안된 변경을 로컬에서 검증합니다. 이미 검증한 패치를 다시 적용할 때는 AI가 필요 없습니다.

상태 확인에 실패한 응답에도 `X-MergeCue-Version` 헤더로 배포 버전이나 전체 커밋 SHA를 보내세요. GitHub에서 이력을 가져온 경우 전체 SHA를 사용합니다. 버전 일치는 원인 후보를 좁히는 단서입니다. 배포 시각만 가까운 경우에는 자동 수정을 시도하지 않습니다.

**수정할 파일과 선택한 테스트의 소스를 AI 제공자에게 공유해도 되는 경우에만 수정안을 요청하세요.** 장애가 진행 중이고 배포 버전이 정확히 일치해야 하며, 로컬 저장소에 배포한 커밋이 있어야 합니다. 아래 예제의 장애 ID와 파일 경로를 실제 값으로 바꾸세요.

```sh
mergecue repair --service invoices --env production \
  --incident incident-1798621510000 --repo . --file src/invoice.mjs --branch \
  --ai-command /absolute/path/to/adapter
```

- 기본 검증은 정적 import 오류를 재현한 뒤 수정 후 다시 검사합니다. 로직 오류라면 `--test test/pricing.test.mjs`를 추가하세요. 배포한 커밋의 회귀 테스트가 수정 전 실패하고 수정 후 통과해야 합니다. 로컬 Docker에서 실행하므로 `node:24-bookworm-slim` 이미지를 미리 받아두세요.
- 검증된 패치는 로컬에 비공개로 저장합니다. `--branch`를 추가하면 기존 작업 파일과 스테이징 상태를 유지하면서 배포한 커밋에서 새 로컬 브랜치를 만듭니다. 원격 푸시와 병합, 배포는 사용자가 결정하고 실행합니다.
- 감시 중 자동 수정을 시도하려면 `watch`에 `--auto-repair --repo . --file src/invoice.mjs --ai-command /absolute/path/to/adapter`를 추가하세요. 먼저 전송할 소스와 제공자 이용료를 확인하세요.
- 기본 저장 위치는 `~/.local/state/mergecue`입니다. `XDG_STATE_HOME` 또는 `--state DIR`로 변경하면 관련 명령에 같은 설정을 사용하세요.

[상세 운영 가이드](incidents.md) · [개인정보 및 보안](../SECURITY.md)

## 병합 전 PR 검사

[PR 검사 데모](https://jinseokim-a.github.io/mergecue/)에서 **Defer #43**으로 43번 PR을 보류한 뒤 **Show full queue**로 전체 조합을 복원하고 **Try the fix**를 눌러보세요. 각 조합은 실제 Git 이력으로 계산한 결과를 보여줍니다.

| 예제 PR | 파일 | 변경 내용 |
| --- | --- | --- |
| #41 | `index.mjs` | 통화 함수와 함께 날짜 함수도 다시 내보냅니다. |
| #42 | `date.mjs` | 이름이 `format`인 날짜 함수를 추가합니다. |
| #43 | `invoice.mjs` | `index.mjs`에서 `format`을 가져옵니다. |

각 PR은 단독으로도, 둘씩 묶어도 통과합니다. 세 개를 함께 병합하면 두 모듈이 같은 이름을 내보내 어느 `format`을 가져올지 모호해집니다. `index.mjs`에 다음 한 줄을 추가하면 통화 함수로 정해집니다.

```js
export { format } from './money.mjs';
```

[통합 테스트](../test/integration.test.mjs)는 수정 전후에 가능한 여덟 가지 조합을 모두 Node.js의 실행 결과와 대조합니다. 별도 테스트에서는 관련 없는 브랜치 17개를 추가해도 같은 세 PR을 찾는지 확인합니다.

### GitHub의 열린 PR 검사하기

`OWNER/REPO`를 검사할 GitHub.com 저장소로 바꾸세요. 첫 명령은 기본 브랜치로 향하는 열린 PR 중 초안을 제외하고 오래된 순서로 최대 4개를 선택합니다. 대상 브랜치와 개수(1~20개)를 지정하거나 병합 순서대로 PR 번호를 입력할 수도 있습니다.

```sh
mergecue github OWNER/REPO --open --plan --html queue.html
mergecue github OWNER/REPO --open --base release/2 --limit 6 --plan
mergecue github OWNER/REPO 12 34 56 --plan --format json > result.json
```

자동 선택은 최대 100개의 PR 기록을 확인합니다. 후보가 더 남았을 수 있으면 보고서에 표시합니다. 조건에 맞는 PR이 없으면 종료 코드 2를 반환합니다. 번호를 직접 입력하면 초안도 포함할 수 있습니다. 선택한 PR은 모두 대상 브랜치가 같아야 합니다.

GitHub에서 PR 정보와 선택한 브랜치의 이력을 임시 Git 저장소로 내려받으므로 다운로드 용량이 클 수 있습니다. 가져온 커밋 ID를 검증하고 PR에 기록된 기준 커밋이 오래됐으면 현재 대상 브랜치를 기준으로 검사합니다. 비공개 저장소에 접근하거나 API 요청 제한이 걸린 경우 콘텐츠와 PR 읽기 권한이 있는 `MERGECUE_GITHUB_TOKEN`을 사용하세요.

### 로컬 브랜치 검사하기

```sh
mergecue check --base main feature/dates feature/billing --plan --html local.html
mergecue check --base origin/main topic-a topic-b --strict --format json > local.json
mergecue check --repo ../project --base main topic-a --format markdown
```

커밋한 변경만 검사하므로 아직 커밋하지 않은 작업 파일과 스테이징된 변경은 제외됩니다. 저장한 HTML을 열면 오프라인에서도 각 조합의 결과를 볼 수 있습니다. 기존 보고서를 덮어쓰려면 `--force`를 사용하세요.

### 보류할 PR 선택하기

`--plan`을 추가하면 검사에 통과한 조합 중 가능한 한 많은 PR을 유지하는 대안을 최대 세 가지 제안합니다. 예를 들어 데모에서 41번과 42번을 유지하고 43번을 보류하는 대안을 선택하면 해당 두 PR의 검사 결과가 보입니다. 실제 병합이나 파일 수정, 댓글 작성은 일어나지 않습니다.

후보가 하나 이상이고 지원하는 소스 파일이 있는 조합만 제안합니다. 기본 설정에서는 일부 항목을 검사하지 못한 조합도 포함될 수 있습니다. `--strict`를 쓰면 건너뛴 항목이 있는 조합은 제외됩니다. 탐색이 끝나지 않았다면 더 많은 PR을 유지하는 대안이 남아 있을 수 있습니다. 일부 조합이 통과해도 **종료 코드는 전체 조합의 결과로 결정됩니다.**

### GitHub Actions에서 실행하기

검사할 저장소의 `.github/workflows/rehearse.yml`에 아래 예제를 저장하세요. **Actions → Rehearse PRs → Run workflow**에서 `open` 또는 공백으로 구분한 PR 번호를 입력해 실행합니다.

```yaml
name: Rehearse PRs
on:
  workflow_dispatch:
    inputs:
      prs:
        description: Enter open or a list of PR numbers in merge order
        default: open
        required: true
        type: string
permissions:
  contents: read
  pull-requests: read
jobs:
  rehearsal:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with:
          node-version: 24
          package-manager-cache: false
      - uses: jinseokim-a/mergecue@v0.4.0
        id: cue
        with:
          pull-requests: ${{ inputs.prs }}
          token: ${{ github.token }}
          plan: 'true'
```

액션은 작업 요약을 생성하며 PR에 댓글을 남기지 않습니다. `pull-requests: open`에는 `base`와 `limit`을 함께 지정할 수 있습니다. 전체 이력을 내려받은 저장소에서는 `base`와 공백으로 구분한 `refs`로 로컬 브랜치를 지정할 수 있습니다. 운영 환경에서는 검토한 커밋 SHA로 액션 버전을 고정하세요. [CI 예제](../.github/workflows/ci.yml)에서 로컬 검사를 실행하는 방법을 볼 수 있습니다.

| 출력 | 의미 |
| --- | --- |
| `status`, `skipped` | 전체 조합의 검사 결과와 검사하지 못한 항목 수 |
| `keep`, `defer` | 첫 대안에서 유지하거나 보류할 후보의 JSON 배열. 대안이 없으면 빈 배열 |
| `optimal` | 더 큰 조합이 없음을 확인했는지 여부. 대안 탐색을 요청하지 않으면 빈 값 |
| `truncated` | 자동 선택에서 확인하지 못한 PR이 더 있을 가능성 |
| `report`, `html` | 실행 환경에 저장된 JSON과 오프라인 HTML 보고서의 경로 |

전체 조합 검사에 실패해도 보고서를 읽으려면 다음 단계에 `if: always()`를 지정하세요. 준비 단계에서 실패하면 출력값이 없을 수 있습니다.

## PR 검사 결과 읽기

- **Clear**는 기준 브랜치와 비교해 검사한 범위 안에서 새로운 import 오류가 발견되지 않았다는 뜻입니다. 건너뛴 항목 수도 확인하세요.
- **Broken**은 모듈이나 내보낸 이름이 없거나 같은 이름의 출처가 여러 곳인 경우입니다. 검증된 재현 조합에서는 어느 후보 하나를 빼더라도 해당 오류가 재현되지 않습니다. 같은 오류를 일으키는 다른 조합도 있을 수 있습니다.
- **Conflict**는 지정한 순서로 Git 병합을 시도하다 충돌이 발생했다는 뜻입니다. 보고서에 충돌 파일을 표시하며, 해당 조합의 import 검사는 수행하지 못합니다.

후보가 1~4개면 입력 순서를 유지하면서 모든 부분집합을 검사합니다. 5~20개면 기준 브랜치, 각 후보 단독, 전체 조합을 검사한 뒤 최대 120회 검사 범위에서 원인을 좁힙니다. 검사하지 않은 조합의 결과는 알 수 없습니다. 충돌이 생기거나 검사 한도에 도달하면 원인 조합을 확정하지 못할 수 있습니다.

| 종료 코드 | 의미 |
| --- | --- |
| `0` | 새로운 import 오류나 Git 충돌이 없거나 데모가 예상한 결과를 재현함 |
| `1` | 새로운 import 오류 또는 Git 충돌이 있음 |
| `2` | 입력값 오류, 실행 실패 또는 `--strict`에서 검사 범위가 불완전함 |

## 지원 범위와 한계

`.js`, `.mjs`, `.jsx`, `.ts`, `.mts`, `.tsx` 파일의 정적 import와 재내보내기(re-export)를 추적합니다. 상대 경로와 커밋된 `tsconfig.json` 및 `jsconfig.json`의 일부 경로 별칭을 처리합니다. 정확한 키, 와일드카드 하나가 있는 패턴, 여러 대체 경로의 순차 탐색, 로컬 설정 상속, 일반적인 컴파일 결과 확장자를 지원합니다.

해석할 수 없는 별칭, 외부 패키지, 동적 import, CommonJS, 컴파일러 설정에 따라 달라지는 타입 import, 지원하지 않는 문법은 분석에 제한이 있습니다. 타입만 가져올 때는 `import type`을 명시하세요. MergeCue는 번들러를 실행하거나 프로젝트의 타입을 검사하지 않으므로 기존 빌드와 테스트도 계속 실행하세요. 보고서를 공유하기 전에 내부 파일명, 브랜치명, 심벌 이름, 모듈 경로가 포함됐는지 확인하세요.

[동작 원리와 한계](design.md) · [기여 방법](../CONTRIBUTING.md) · [보안](../SECURITY.md) · [MIT 라이선스](../LICENSE)
