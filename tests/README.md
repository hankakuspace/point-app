# 隔離検証の再現

製品コード・テストはこのrepo内。実案件台帳・認証情報・顧客データは不要です。`npm ci`でlock通りの依存を用意してください（検証済みNode/SDKバージョンは既存lockに従う）。追加のテスト依存はありません。

## Emulator

Java21とFirestore Emulator 1.19.8（Firebase公式配布）を検証用ツールとして別途用意します。JARはGitに登録しません。Firebase CLIで取得済みの同版JARも利用可能です。本番プロジェクト・ADC・サービスアカウントは不要です。

```sh
java -jar "$FIRESTORE_EMULATOR_JAR" --host=127.0.0.1 --port=8787 --project_id=demo-pointman-phase5
```

別端末でrepoをカレントにし、以下を直列で実行します。runnerは全子プロセスにloopback・demoプロジェクトを設定し、Firebase資格情報等を除外します。各テストにも本番拒否guardがあります。他のEmulatorテストを並行しないでください。各suiteはdemoデータをresetします。

```sh
node tests/run-isolated.cjs --all
node tests/run-isolated.cjs plan-output-policy
# 同じCSV競合条件を30回再現する場合のみ
node tests/run-isolated.cjs --stability
```

`--all`は既存412ケース。追加のplan保存先境界4ケースは独立指定です。対象suite名を列挙すれば部分実行できます。失敗・件数不一致で停止し、テスト側で再試行して成功に見せません。CSV製品側の限定再試行は既存仕様を検証します。

出力は既定でrepo親の`test-evidence/phase5-order-adjustment-20261214/<timestamp>/`。`POINTMAN_TEST_OUTPUT_DIR`で明示できます。実CLIのplan保存先検証のため、repoの親案件フォルダ内・repo外を指定してください。原本/ソースへ出力せず、同名成果物を上書きしない新規ディレクトリを使用します。

`tests/.artifacts/`のみ限定ignoreです。repo内へplanを保存することは許可されません。テストのassert・データ件数・同時実行条件を成功目的で変更しないでください。

## 合成データ

`order-recalculation.cjs`47件、`order-recalculation-emulator.cjs`33件は合成shop/order/customer/operation/receiptを使用します。220→-186→34、手動履歴対応と再送0ptを維持しています。`#1425`は既知の業務シナリオ名のみで、実IDは含みません。

API9+購入版保持2、CSV再試行17、安定性driverもrepo内です。実API監査・実顧客情報・本番移行台帳は含めません。実API成功をmockテストで代用しません。

実アプリ認証・Firestore接続情報は検証に使用しないこと。テストログは合成データのみであり、Gitへ登録しません。終了後は起動したEmulatorを通常終了します。依存・本番設定・認証・Webhookを変更する手順はありません。

## 先行監査との分割検証

`node tests/run-isolated.cjs cli-audit-split` は実APIで観測した金額・明細数・返金数だけを使い、ID・明細配賦など未保持項目を合成したmockと実Firestore EmulatorでCLIのplanを検証します。生の実API応答の再生や本番CLI通し成功ではありません。条件不足保留・0pt pending・再送時の残高34維持を検証します。既存412ケースの件数には含めません。

第6工程: `node tests/run-isolated.cjs order-reversal order-reversal-snapshot order-reversal-emulator`。Emulatorは127.0.0.1:8787、demo-pointman-phase6のみ。全額取消と利用返還は別履歴、資金不足は全体保留、CLI planは書込なし。既存本番への接続・テスト注文・実ポイント操作は禁止。
