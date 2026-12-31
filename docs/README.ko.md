# MergeCue

**병합 전에는 함께 넣으면 오류가 나는 PR을 찾고, 배포 후에는 장애를 감지해 배포 기록과 대조합니다.**

[PR 검사 데모](https://jinseokim-a.github.io/mergecue/) · [장애 대응 데모](https://jinseokim-a.github.io/mergecue/incidents.html) · [다운로드](https://github.com/jinseokim-a/mergecue/releases/latest) · [English](../README.md)

PR 검사 데모에서 **Defer #43**을 누르면 43번을 보류한 조합을 볼 수 있습니다. **Show full queue**로 전체 조합을 복원하세요. 세 개를 모두 켠 뒤 **Try the fix**를 누르면 같은 조합을 한 줄 수정한 결과로 다시 볼 수 있습니다.

![세 PR을 모두 선택했을 때 format의 출처가 두 곳으로 갈리는 화면](demo.png)

예제의 세 PR은 서로 다른 파일을 고칩니다. 41번은 날짜 함수를 다시 내보내고, 42번은 날짜 모듈에 `format`을 추가하고, 43번은 청구서에서 `format`을 가져옵니다. 둘씩은 통과하지만 셋이 합쳐지면 통화와 날짜 모듈이 같은 이름을 내보내 청구서에서 함수를 가져올 수 없습니다.

`index.mjs`에 다음 한 줄을 추가하면 통화 함수가 선택됩니다.

```js
export { format } from './money.mjs';
```

## 바로 실행하기

Linux 또는 macOS에서 Node.js 22.13 이상과 Git 2.43 이상이 필요합니다.

```sh
npx --yes github:jinseokim-a/mergecue#v0.3.0 demo --html demo.html
npx --yes github:jinseokim-a/mergecue#v0.3.0 demo --incident --html incident.html
```

반복 사용하려면 [릴리스](https://github.com/jinseokim-a/mergecue/releases/latest)에서 설치 파일을 내려받아 다음 명령을 실행하세요. 설치 파일 안에 분석에 필요한 패키지가 포함되어 있습니다.

```sh
npm install --global --offline --ignore-scripts ./mergecue-0.3.0.tgz
mergecue demo --fixed
mergecue check --base main feature/dates feature/billing --plan --html report.html
```

## 배포 후 장애 감지

[장애 대응 데모](https://jinseokim-a.github.io/mergecue/incidents.html)에서 **Inspect the fix**를 누르면 잘못된 import가 어떻게 바뀌었는지 볼 수 있습니다. **Check recovery**를 누르면 정상 응답으로 장애가 종료되는 시점을 확인할 수 있습니다. 데모는 예제 데이터와 저장된 수정안을 사용하며 AI에 새 요청을 보내지 않습니다.

실제 서비스에 연결하려면 정상적으로 배포한 커밋과 버전을 기록하고, 관리하는 서비스의 상태 확인 URL로 바꿔 실행하세요.

```sh
mergecue deploy --service invoices --env production --repo . --ref HEAD --version v1.4.1
mergecue watch --service invoices --env production --url http://127.0.0.1:8080/health --port 0
```

감시를 시작하면 로컬 대시보드 주소가 출력됩니다. 기본 설정은 점검 사이 5초, 제한 시간 3초입니다. 3회 연속 실패하면 장애를 열고 2회 연속 성공하면 종료합니다. HTTP 2xx만 정상으로 처리하며 응답 본문은 저장하지 않습니다. Ctrl+C로 중지하거나 `--checks 12`처럼 횟수를 정할 수 있습니다.

다른 터미널에서 같은 서비스와 환경의 보고서를 저장할 수 있습니다.

```sh
mergecue report --service invoices --env production --html incident.html
```

GitHub의 성공한 배포 이력을 가져오려면 다음 명령을 사용하세요. 서비스마다 다른 이름을 사용하고 환경 이름은 GitHub에 등록된 값과 일치시켜야 합니다.

```sh
mergecue deploy --service mergecue --env github-pages --github jinseokim-a/mergecue --limit 10
```

## AI가 수정안을 만들고 검증하는 방법

실패 응답에도 `X-MergeCue-Version: v1.4.1`처럼 버전 또는 전체 커밋 SHA를 포함하세요. GitHub 이력을 가져온 경우에는 전체 SHA를 사용합니다. 버전 일치는 원인 후보를 좁히는 근거입니다. 버전 없이 시각만 가까운 배포는 자동 수정 대상에서 제외합니다.

```sh
mergecue repair --service invoices --env production \
  --incident incident-1798621510000 --repo . --file src/invoice.mjs --branch
```

실제 보고서에 나온 장애 ID와 수정할 파일로 바꾸세요. 기본 제공자는 로그인된 OmO CLI의 GPT-6.3 Astra Extra High입니다. `--ai-command`로 별도 어댑터의 절대 경로를 줄 수도 있습니다.

- 기본 검증은 지정한 파일의 정적 import 오류를 재현하고 수정 후 다시 검사합니다. 실행 중 오류라면 `--test test/pricing.test.mjs`를 지정하세요. 로컬 Docker 데몬과 미리 받은 `node:24-bookworm-slim` 이미지가 필요합니다. 배포 커밋에 포함된 테스트가 수정 전 실패하고 수정 후 같은 개수로 통과해야 합니다.
- 기본 결과물은 비공개 패치입니다. `--branch`를 쓰면 배포 커밋 기준으로 로컬 수정 브랜치를 만들고 기존 작업 파일과 스테이징을 유지합니다. 원격 푸시와 운영 배포는 수행하지 않습니다.
- 감시 중 자동으로 시도하려면 `watch`에 `--auto-repair --repo . --file src/invoice.mjs`를 추가합니다. 이 설정은 해당 파일의 배포본과 지정한 테스트 소스를 AI 제공자에게 전송할 수 있습니다. 민감한 소스와 비용을 확인한 뒤 켜세요. 일반 감시나 보고서는 AI 호출을 하지 않습니다.
- 기본 기록 위치는 `~/.local/state/mergecue`입니다. `XDG_STATE_HOME` 설정 또는 `--state DIR`로 변경할 수 있습니다. 모든 명령에서 같은 저장 위치를 사용하세요.

[상세 운영 가이드](incidents.md) · [개인정보 및 보안](../SECURITY.md)

## 열린 PR 자동 선택

`OWNER/REPO`를 검사할 저장소로 바꾸세요. 첫 명령은 기본 브랜치로 향하는 열린 PR 중 초안을 제외하고 오래된 순서로 최대 4개를 가져옵니다. 두 번째 명령은 대상 브랜치와 개수를 지정합니다. 세 번째 명령은 입력한 PR 번호 순서로 병합을 시뮬레이션합니다.

```sh
mergecue github OWNER/REPO --open --plan --html queue.html
mergecue github OWNER/REPO --open --base release/2 --limit 6 --plan
mergecue github OWNER/REPO 12 34 56 --plan --format json > result.json
```

자동 선택은 최대 100개의 PR 기록을 읽습니다. 후보가 더 남았을 수 있으면 `selection.truncated`가 `true`입니다. 후보가 하나도 없으면 종료 코드 2를 반환합니다. PR 번호를 직접 지정하면 초안도 포함할 수 있습니다.

GitHub 모드는 선택한 브랜치의 이력을 임시 폴더에 받습니다. 큰 저장소에서는 이미 내려받은 로컬 브랜치를 `check`로 검사하는 편이 좋습니다. 비공개 저장소에는 콘텐츠와 PR 읽기 권한이 있는 `MERGECUE_GITHUB_TOKEN`을 사용합니다.

## 보류할 PR 찾기

`--plan`은 검사한 조합 중 새 import 오류와 Git 충돌이 없고 지원하는 소스 파일이 하나 이상 있는 조합을 찾습니다. 가장 많은 변경을 유지하는 대안을 최대 세 가지 보여줍니다. 보고서에서 대안을 눌러도 실제 브랜치와 PR은 바뀌지 않습니다.

- `keep`은 유지할 후보, `defer`는 보류할 후보입니다.
- `optimal: false`이면 더 많은 후보를 유지할 수 있는 조합이 남아 있을 수 있습니다.
- `--strict`를 함께 쓰면 일부 검사를 건너뛴 조합은 제안하지 않습니다.
- 대안이 통과해도 전체 조합에 오류나 충돌이 있으면 종료 코드는 1입니다.

커밋한 `tsconfig.json`과 `jsconfig.json`의 경로 별칭도 검사합니다. 경로를 특정하기 어렵거나 TypeScript 컴파일 과정에서 사라질 수 있는 import는 검사 제한 항목으로 남깁니다.

## 결과 읽기

- **Clear**는 검사한 범위에서 새 오류가 없다는 뜻입니다. 건너뛴 항목도 확인하세요.
- **Broken**은 모듈이나 내보낸 이름이 사라졌거나 같은 이름의 출처가 여러 곳인 경우입니다.
- **Conflict**는 Git 병합 단계에서 충돌이 났다는 뜻입니다. 파일 충돌을 먼저 해결하세요.

후보가 4개 이하면 입력 순서를 유지해 모든 부분집합을 검사합니다. 5~20개라면 최대 120개 조합 안에서 원인을 좁힙니다. 확인된 조합에서 하나라도 빼면 해당 오류가 재현되지 않습니다. 더 작은 다른 조합이 있을 수 있습니다.

PR 검사는 대상 프로젝트의 코드를 실행하지 않습니다. 커밋하지 않은 변경은 검사에서 제외됩니다. 외부 패키지, 동적 import, CommonJS와 번들러 별칭 등은 분석이 제한됩니다. 빌드와 테스트는 별도로 실행하세요. 공유 전 보고서에 내부 파일명과 브랜치명이 들어 있는지 확인하세요.

[GitHub Actions 설정과 종료 코드](../README.md) · [기여 방법](../CONTRIBUTING.md) · [MIT 라이선스](../LICENSE)
