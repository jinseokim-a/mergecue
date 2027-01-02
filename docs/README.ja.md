# MergeCue

[한국어](README.ko.md) · [English](../README.md) · **日本語**

**一緒にマージするとインポートエラーが起きる PR の組み合わせを見つけ、障害発生時のバージョンをデプロイ履歴と照合します。**

[![CI の実行状況](https://github.com/jinseokim-a/mergecue/actions/workflows/ci.yml/badge.svg)](https://github.com/jinseokim-a/mergecue/actions/workflows/ci.yml)
[![ライセンス](https://img.shields.io/badge/license-MIT-176045)](../LICENSE)

[PR のデモを試す](https://jinseokim-a.github.io/mergecue/) · [インシデントの経過を再生する](https://jinseokim-a.github.io/mergecue/incidents.html) · [ダウンロード](https://github.com/jinseokim-a/mergecue/releases/latest)

> **MergeCue は AI ツールなしで使えます。** PR のチェック、マージ候補の選定、デプロイ履歴の確認、障害監視、レポート作成には、AI サービスの API キーも契約も不要です。AI を使うのは、`repair` または `watch --auto-repair` でコードの修正案を自動生成するときだけです。

- **マージ前**は、GitHub のプルリクエスト（PR）やローカルのコミットを組み合わせてチェックします。JavaScript や TypeScript でインポートエラーが起きる箇所を示し、マージを保留する PR を提案します。ブランチをチェックアウトしたり、プロジェクトのコードを実行したりせずに、Git オブジェクトを読み取ります。
- **デプロイ後**は HTTP エンドポイントを監視し、障害の発生時刻と成功したデプロイの履歴を照合します。結果はローカルのダッシュボードやオフラインレポートで確認できます。

[![PR を 2 件残す方法を 3 通り示した対話型レポートです。2 つのモジュールが index.mjs 経由で format をエクスポートしているため、invoice 側でどちらの format をインポートするのかが曖昧になっています。](demo.png)](https://jinseokim-a.github.io/mergecue/)

## クイックスタート

上の 2 つのデモはブラウザで動作し、インストールもアカウントも不要です。CLI を実行するには、Linux または macOS で **Node.js 22.13+** と **Git 2.43+** を使用してください。

以下のどちらかのコマンドを実行し、生成された HTML ファイルをブラウザで開いてください。インシデントのリプレイでは、模擬的な HTTP チェックと記録済みの編集内容を使います。どちらのデモも AI プロバイダーにリクエストを送りません。

```sh
npx --yes github:jinseokim-a/mergecue#v0.4.0 demo --html demo.html
npx --yes github:jinseokim-a/mergecue#v0.4.0 demo --incident --html incident.html
```

繰り返し使う場合は、[mergecue-0.4.0.tgz](https://github.com/jinseokim-a/mergecue/releases/download/v0.4.0/mergecue-0.4.0.tgz) をダウンロードし、保存先のディレクトリで次のコマンドを実行してください。アーカイブにはパーサーとその依存パッケージが同梱されているため、オフラインでインストールできます。

```sh
npm install --global --offline --ignore-scripts ./mergecue-0.4.0.tgz
mergecue --version
mergecue demo
mergecue demo --fixed
```

## デプロイ後の障害検知

[インシデントのリプレイ](https://jinseokim-a.github.io/mergecue/incidents.html)で **Inspect the fix** を選択すると、HTTP 503 が 3 回返された後の修正内容を確認できます。**Check recovery** を選択すると、正常な応答が 2 回続いてインシデントがクローズされる様子を確認できます。パッチを検証しただけでは、インシデントはクローズされません。

### サービスを監視する

デプロイが成功したら `deploy` を実行し、デプロイしたバージョンとコミットを記録します。コードの公開は引き続き既存のデプロイ手順で行います。`HEAD` は実際にデプロイしたコミットに、URL はお使いのサービスのヘルスチェック用 URL に置き換えてください。

```sh
mergecue deploy --service invoices --env production --repo . --ref HEAD --version v1.4.1
mergecue watch --service invoices --env production --url http://127.0.0.1:8080/health --port 0
```

`watch` が出力するローカルダッシュボードの URL を開きます。デフォルトでは、チェックの間隔は 5 秒、応答のタイムアウトは 3 秒です。HTTP 2xx の応答だけを正常とみなします。3 回連続で失敗するとインシデントをオープンし、2 回連続で成功するとクローズします。レスポンスボディは一切保存しません。フォアグラウンドで実行中のプロセスは Ctrl+C で停止できます。`--checks 12` のようにチェック回数に上限を設定することもできます。

別のターミナルで、同じサービスと環境のオフラインレポートを保存します。

```sh
mergecue report --service invoices --env production --html service-report.html
```

GitHub から成功したデプロイの記録をインポートすることもできます。この例では、MergeCue 自身の GitHub Pages のデプロイ履歴を読み込みます。お使いのリポジトリに登録されている環境名を指定してください。

```sh
mergecue deploy --service mergecue --env github-pages --github jinseokim-a/mergecue --limit 10
```

### AI でコードの修正案を生成する（任意）

新しい修正案を作るには、[互換アダプター](incidents.md#adapter-protocol)の絶対パスを `--ai-command` で指定するか、環境変数 `MERGECUE_AI_COMMAND` に設定してください。両方ある場合はコマンドラインの指定が優先されます。MergeCue が修正内容をローカルで検証します。検証済みのパッチを再適用するときはプロバイダー不要です。

ヘルスチェックに失敗したときも、レスポンスに `X-MergeCue-Version` ヘッダーを含めてください。値には記録したバージョンか、コミットの完全な SHA を使います。GitHub からインポートしたデプロイでは完全な SHA を使います。バージョンの一致は原因を探る手がかりになります。デプロイと障害発生のタイミングだけを根拠に修正を許可することはできません。

**修正対象のソースファイルと、指定したテストの内容を AI プロバイダーと共有できる場合にのみ、修正案をリクエストしてください。** インシデントが未解決で、バージョンが完全に一致し、デプロイしたコミットがローカルにあることが条件です。以下のインシデント ID とファイルパスを実際の値に置き換えてください。

```sh
mergecue repair --service invoices --env production \
  --incident incident-1798621510000 --repo . --file src/invoice.mjs --branch \
  --ai-command /absolute/path/to/adapter
```

- デフォルトのチェックでは、静的インポートのエラーを再現し、修正後にもう一度解析します。ロジックの不具合を検証するには、`--test test/pricing.test.mjs` を追加してください。コミット済みの回帰テストが、ローカルの Docker コンテナ内で修正前には失敗し、修正後には成功する必要があります。`node:24-bookworm-slim` イメージをあらかじめローカルに読み込んでおいてください。
- 検証済みのパッチはローカルに保存されます。`--branch` を指定すると、現在のチェックアウトやステージング領域を変更せずに、デプロイしたコミットを起点とするローカルブランチも作成します。MergeCue が修正をプッシュ、マージ、デプロイすることはありません。
- 自動で修正を試すには、`watch` に `--auto-repair --repo . --file src/invoice.mjs --ai-command /absolute/path/to/adapter` を追加してください。共有するデータと、プロバイダーの利用で発生しうる料金を事前に確認してください。
- デフォルトでは、状態を `~/.local/state/mergecue` に保存します。保存先を変更するには `XDG_STATE_HOME` を設定するか、すべてのコマンドで同じ `--state DIR` を指定してください。

[インシデント対応ガイド](incidents.md) · [プライバシーとセキュリティ](../SECURITY.md)

## マージ前の PR チェック

[ブラウザデモ](https://jinseokim-a.github.io/mergecue/)を開き、**Defer #43**、**Show full queue**、**Try the fix** の順に選択します。選択するたびに、実際の Git 履歴から算出した結果が再生されます。

| PR の例 | ファイル | 変更内容 |
| --- | --- | --- |
| #41 | `index.mjs` | 金額処理用のヘルパー関数に加えて、日付処理用のヘルパー関数も再エクスポートします |
| #42 | `date.mjs` | 日付用の `format` 関数を追加します |
| #43 | `invoice.mjs` | `index.mjs` から `format` をインポートします |

どの PR も単独ではチェックに合格します。どの 2 件を組み合わせても合格します。ところが 3 件を組み合わせると、2 か所の `export *` によって `format` がどちらの関数を指すか曖昧になります。`index.mjs` でエクスポート元を 1 か所明示すると、この問題は解消します。

```js
export { format } from './money.mjs';
```

[統合テスト](../test/integration.test.mjs)では、この変更の前後で全 8 通りの組み合わせについて、MergeCue の判定を Node.js の実行結果と照合します。別のテストでは、無関係なブランチを 17 本追加しても、MergeCue が同じ 3 本に絞り込めることを確認します。

### GitHub でオープン中の PR をチェックする

`OWNER/REPO` を GitHub.com 上のリポジトリに置き換えてください。最初のコマンドは、デフォルトブランチをマージ先とするオープン中の PR からドラフトを除き、作成日時の古い順に最大 4 件を選びます。マージ先のブランチや件数（1～20 件）を指定することも、対象の PR 番号をマージ順に列挙することもできます。

```sh
mergecue github OWNER/REPO --open --plan --html queue.html
mergecue github OWNER/REPO --open --base release/2 --limit 6 --plan
mergecue github OWNER/REPO 12 34 56 --plan --format json > result.json
```

自動選択では最大 100 件の PR 情報を調べます。ほかにも PR が存在する可能性がある場合は、その旨がレポートに表示されます。キューに条件を満たす PR がない場合は終了コード `2` を返します。PR 番号を直接指定する場合はドラフトも含められます。選択したすべての PR でマージ先のブランチが同じである必要があります。

MergeCue は GitHub のメタデータを読み取り、選択した ref を履歴ごと一時的なベアリポジトリにフェッチします。ダウンロード量が大きくなることがあります。フェッチしたコミット ID を検証する際、PR に記録されているベースが古い場合は、マージ先ブランチの現在の ref を使います。プライベートリポジトリを使う場合やレート制限にかかる場合は、リポジトリのコンテンツとプルリクエストの読み取り権限を持つトークンを `MERGECUE_GITHUB_TOKEN` に設定してください。

### ローカルブランチをチェックする

```sh
mergecue check --base main feature/dates feature/billing --plan --html local.html
mergecue check --base origin/main topic-a topic-b --strict --format json > local.json
mergecue check --repo ../project --base main topic-a --format markdown
```

チェックの対象はコミット済みのリビジョンだけです。作業ツリーで変更したファイルやステージング済みの変更は事前検証に含めません。HTML ファイルを開くと、保存した組み合わせの結果をオフラインで再生できます。既存のレポートを上書きするには `--force` を指定してください。

### マージを保留する PR を選ぶ

`--plan` を追加すると、チェックに合格した組み合わせを、含まれる候補の数が多い順に最大 3 案取得できます。デモでは、#41 と #42 を残して #43 を保留する案がその 1 つです。この案を選択すると、2 件の PR を実際に組み合わせてチェックした結果を再生できます。マージ、編集、投稿は行いません。

プランナーが提案するのは、候補を 1 件以上含み、対応するソースファイルがあり、チェックを実施した組み合わせだけです。デフォルトでは、一部しかチェックできなかった組み合わせも提案の対象になります。`--strict` を指定すると、スキップが 1 件でもある組み合わせをすべて除外します。探索が完了しなかった場合、より多くの候補を含む組み合わせを見落とすことがあります。より小さな組み合わせが合格しても、**終了コードはキュー全体の結果で決まります**。

### GitHub Actions で実行する

次の例をチェック対象のリポジトリに `.github/workflows/rehearse.yml` として保存してください。**Actions → Rehearse PRs → Run workflow** から、`open` またはスペース区切りの PR 番号を入力して実行します。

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

このアクションはジョブのサマリーに結果を書き込みます。コメントは投稿しません。`pull-requests: open` の場合は `base` と `limit` も指定できます。履歴をすべて取得済みの既存のチェックアウトを使う場合は、`base` とスペース区切りの `refs` を指定します。本番環境では、各アクションをレビュー済みのコミット SHA に固定してください。テスト済みのローカルワークフローについては [CI ワークフロー](../.github/workflows/ci.yml)を参照してください。

| 出力 | 意味 |
| --- | --- |
| `status`, `skipped` | キュー全体の判定結果と、チェックできなかった箇所の数です |
| `keep`, `defer` | 最初の案で残す候補と保留する候補をそれぞれ表す JSON 配列です。案がない場合はどちらも空の配列です |
| `optimal` | 条件を満たす、より大きな組み合わせが存在しないと確認できたかどうかを示します。プランの作成を指定しなかった場合は空です |
| `truncated` | 自動選択でほかの PR を取りこぼした可能性があるかどうかを示します |
| `report`, `html` | ランナー上の JSON レポートとオフライン用 HTML レポートのパスです |

キューのチェックに失敗してもレポートを作成するには、後続のステップに `if: always()` を指定し、そこでチェックを行ったステップの出力を読み取ってください。セットアップに失敗すると、出力が何も書き込まれないことがあります。

## PR のチェック結果の見方

- **Clear** は、チェックしたインポートの範囲で、ベースと比べて新たなエラーが検出されなかったことを示します。この結果を判断の材料にする前に、スキップされた件数を確認してください。
- **Broken** は、モジュールが見つからない、エクスポートが見つからない、またはエクスポートが曖昧であることを示します。再現を確認した組み合わせからどの 1 件を取り除いても、検証した範囲ではそのエラーが発生しなくなります。ほかの組み合わせでも同じエラーが起きることがあります。
- **Conflict** は、指定された順序で Git がマージできなかったことを示します。競合したファイルはレポートに一覧表示されます。この場合、組み合わせた状態でのインポートはチェック済みとはみなしません。

候補が 1～4 件の場合、MergeCue は指定された順序を保ったまま、すべての組み合わせをチェックします。5～20 件の場合は、ベース、各候補単独、キュー全体をチェックした後、合計 120 回のチェックを上限に、キュー全体で検出された問題を再現する組み合わせを絞り込みます。競合やチェック回数の上限により、未検証の組み合わせが残り、原因を絞り込めないことがあります。CLI の合否は**キュー全体**の結果で決まります。

| 終了コード | 意味 |
| --- | --- |
| `0` | 新たなインポートエラーも Git の競合もない場合、またはデモが想定どおりの結果を再現した場合 |
| `1` | 新たなインポートエラーまたは Git の競合がある場合 |
| `2` | 入力が不正な場合、処理に失敗した場合、または `--strict` を指定していてチェック範囲が不完全な場合 |

## 対応範囲

MergeCue は `.js`、`.mjs`、`.jsx`、`.ts`、`.mts`、`.tsx` ファイル内の静的インポートと再エクスポートを追跡します。相対パスで指定したモジュールのほか、コミット済みの `tsconfig.json` と `jsconfig.json` に定義されたパスエイリアスの一部を解決できます。完全一致のキー、ワイルドカードを 1 つ含むパターン、指定順のフォールバック、ローカル設定ファイルの継承、コンパイル後のファイルで一般的に使われる拡張子に対応しています。

未解決のエイリアス、外部パッケージ、動的なモジュールの読み込み、CommonJS、コンパイラーに依存する型のインポート、未対応の構文があると、チェックできる範囲が限られることがあります。必要に応じて `import type` を明示してください。MergeCue はバンドラーを実行せず、プロジェクトの型チェックも行いません。ビルドとテストは引き続き実行してください。レポートには、非公開のファイル名、ref 名、シンボル、モジュール指定子が含まれる場合があります。共有する前に内容を確認してください。

[仕組みと制限事項](design.md) · [コントリビューションガイド](../CONTRIBUTING.md) · [セキュリティ](../SECURITY.md) · [MIT ライセンス](../LICENSE)
