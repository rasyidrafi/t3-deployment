# Thread Live — desain backend T3 Code

Status rancangan implementasi. Baseline T3 `64fe9a63cd58b36bf61ef950796c1a2f7fcfcbff`, RawRoute `3acdcccce3a1c2a839d7b3f399ee0316423b8a86`, [Codex Rust](https://github.com/openai/codex/tree/f3fbc8be3a185f7264fe6c065c402125c8f0beed/codex-rs). Temuan berasal dari source dan fixture. Pengujian media dan perilaku model masih diperlukan. Nama komponen `ThreadLive*` dan tabel `thread_live_*` di bawah adalah usulan.

## 1. Kontrak produk

Satu call adalah milik satu thread sejak reservasi sampai berakhir. Semua operasi membawa `threadId`. Environment ditentukan oleh koneksi yang terautentikasi. Server tidak menerima ID environment tujuan dari model. Kunci publik sesi adalah `(environmentId, threadId, voiceSessionId)`. Tidak ada call tanpa thread, pemindahan call, auto-switch, atau routing berdasarkan tab yang sedang terlihat.

- Ketika A aktif, membuka B tidak mengubah apa pun. Start di A dengan request baru atau di B ditolak sebagai `CallBusy`, termasuk selama negosiasi dan penutupan. Retry identik dari pemilik mengacu pada sesi yang sama. Setelah A berakhir, B bisa memulai sesi baru. Callback lama A tidak dapat menulis ke B.
- Permintaan suara untuk bekerja di B tetap dikirim sebagai pesan user di A. Agent A yang memilih tool T3 untuk bekerja lintas thread, mengikuti izin dan aturan T3. Hanya jawaban yang kembali ke A boleh disuarakan. Live tidak memanggil MCP, tidak membuka B, tidak berlangganan ke child, dan tidak menciptakan `delegated_task.request` sendiri.
- Menghentikan audio, mengakhiri call, dan menghentikan run adalah tiga operasi berbeda. End call tidak mengirim Stop, tidak membatalkan antrean dan tidak membuat turn perpisahan.
- Keputusan cakupan untuk instalasi ini adalah satu reservasi aktif per **environment T3** di semua tab, perangkat dan sesi auth yang mengakses server tersebut. Ini mencakup juga operator lain pada server bersama. Pemilik mengendalikan call, pengguna lain hanya menerima busy tanpa detail. Pembatasan ini adalah aturan penerimaan di database, bukan objek percakapan global.
- Dua environment independen memiliki SQLite dan otorisasi masing-masing. [Arsitektur remote T3](../t3code/docs/internals/05_remote.md) tidak menyediakan mutex antarserver. Jika satu instalasi melayani beberapa environment dan larangan simultan juga berlaku antarserver, wajib gunakan satu otoritas reservasi bersama dengan acquire atomik, fencing token dan release bersyarat sebelum mengaktifkan Live di server kedua. Saat otoritas tidak dapat dijangkau, tolak start. Jangan menganggap limit akun RawRoute, localStorage atau lock per koneksi menyelesaikan ini. Untuk rilis pertama aktifkan Live hanya di satu environment per instalasi bila tidak ada otoritas bersama.

## 2. Batas sistem dan komponen

```text
client pemilik ── audio WebRTC ──────────────────────── Live provider
       │                                                      │
       └─ authenticated T3 RPC (SDP, lifecycle, captions)      │
                   │                                          │
          ThreadLiveService(threadId, voiceSessionId) ── RawRoute native V3
                   │             │                     HTTP + sideband WS
          ThreadLiveStore      VoiceThreadBridge
              SQLite             │
                       ThreadMessageIntake.dispatchCommand
                                 │
                        ThreadManagementService
                                 │
                       OrchestratorV2 → EventSink → EffectWorker → provider
                                 │
                       projected events + waitForThread → result → same call
```

T3 server berperan sebagai client delegation bagi RawRoute. Peer WebRTC tetap di perangkat. Server memiliki credential, melakukan signaling dan menjadi satu-satunya pemegang sideband. Browser tidak dapat mengirim frame delegation buatan sendiri lewat API T3. Audio tidak masuk stream domain T3. Sideband dapat merefleksikan PCM sehingga parser tetap harus membuang frame audio sedini mungkin.

Gunakan service Effect dengan `Context.Service`, `Effect.fn`, error bertipe, layer yang dimemoisasi, dan finalizer dalam scope. Ikuti [konvensi Effect](../t3code/docs/internals/02_effect-services.md). Letakkan fitur di `apps/server/src/thread-live/`. Susun layer sekali per environment di komposisi runtime server, gunakan instance ThreadManagement, ThreadLaunch, SQL dan SessionStore yang sudah tersedia. Handler `ws.ts` hanya menangani principal, decode, authorization, dan panggilan service. Scope koneksi RPC tidak memiliki umur call.

| Modul usulan | Tanggung jawab |
|---|---|
| `ThreadLiveService.ts` | Start, connected, lease, end, invalidation, pemulihan, kepemilikan scope per sesi |
| `ThreadLiveStore.ts` | Transaksi reservasi, ledger delegation, transcript final, indeks cursor dan recovery |
| `RawRouteLiveV3.ts` | HTTP SDP, claim WS satu kali, validasi frame, chunk, hangup, error mapping |
| `ThreadLiveContext.ts` | Baca history yang terlihat dan relevan, batas context, anggaran byte, initial items |
| `VoiceThreadBridge.ts` | Kebijakan submit, receipt, korelasi message/run, status pertanyaan, settlement |
| `VoiceReply.ts` | Fungsi murni pemilihan final, deduplikasi, batas ucapan dan pembatalan output lama |

Jangan gunakan pipeline speech dictation yang ada. [Patch OpenAI voice](../patches/openai-voice.patch) mengubah STT, bukan protokol call dua arah. Jangan membuat provider adapter coding baru. Pertahankan event log, worker dan adapter yang sama untuk semua model. Letakkan kontrak RPC di `packages/contracts` dan scope di `RPC_REQUIRED_SCOPES` serta `CLIENT_GUARDED_RPC_SCOPES`. Client yang kelak memanggil mutasi mengikuti `createEnvironmentRpcCommand`. Settings, model picker, kredensial UI, rendering dan pengaturan endpoint di luar rancangan ini.

## 3. Membuka dan menutup sesi

**Prasyarat**. Thread harus sudah ada di server. Untuk draft, gunakan alur launch T3 dengan UUID draft thread yang sudah dialokasikan, project dan pilihan model/mode yang sudah diselesaikan oleh alur normal. `ThreadLaunchInput.initialMessage` opsional. Jalankan [launch](../t3code/apps/server/src/orchestration-v2/ThreadLaunchService.ts#L1537) tanpa pesan, verifikasi hasil dan kesiapan workspace sebelum start. No Project tetap memakai managed scratch. Jangan memicu chat kosong atau membuat project tambahan. Launch kosong bisa menyiapkan worktree dan menjalankan setup. Pertahankan semua pemeriksaan workspace dan izin jalur normal, jangan melakukannya sebagai efek samping retry signaling. Jika setup belum selesai, tunggu atau kembalikan `ThreadNotReady`. Thread kosong tetap ada bila panggilan gagal. Untuk draft yang belum tersimpan, cek busy sebelum launch sebagai optimasi. Hanya reservasi atomik di bawah yang memutuskan pemenang.

**Operasi backend usulan**. Semua selain start diverifikasi terhadap pasangan thread dan sesi, pemilik dan scope. Client tidak memilih provider call ID, tujuan delegation, atau run untuk menerima hasil.

| Operasi | Input tambahan | Hasil |
|---|---|---|
| `thread.live.start` | `threadId, requestId, offerSdp` | `voiceSessionId, answerSdp, connectDeadline` |
| `thread.live.connected` | `voiceSessionId` | Konfirmasi peer tersambung, buka gate delegation |
| `thread.live.heartbeat` | `voiceSessionId` | Perbarui lease pemilik yang masih sah |
| `thread.live.subscribe` | `voiceSessionId, afterSeq` | Snapshot sesi dan event setelah cursor, termasuk caption sementara |
| `thread.live.end` | `voiceSessionId` | Idempoten, hasil closing atau terminal |
| `thread.live.history` | `threadId, beforeSeq, limit` dan sesi tertentu bila membaca transcript | Riwayat final berpaginasi dengan akses pemilik |

```text
reserved → signaling → awaiting_peer → active → closing → ended
    └────────────── kegagalan/expiry ─────────→ closing → failed
```

1. Validasi principal dan scope read + operate, ukuran offer, project dan thread yang writable. Gunakan pemeriksaan T3 untuk thread moved, deleted, archived, readonly, legacy dan batas izin. Jangan mengimpor thread atau mengaktifkan kembali arsip sebagai efek panggilan. Simpan identitas sesi auth server, bukan token. Ikuti [session invalidation](../t3code/apps/server/src/ws.ts#L4898) termasuk proof key dan kedaluwarsa. Start dan setiap submit harus melewati gate startup serta otorisasi yang berlaku.
2. Dalam satu transaksi SQLite, cari replay request pemilik, cocokkan thread dan digest offer. Kalau baru, insert row reserved. Partial unique index memutus balapan. Commit sebelum jaringan. Request sama dengan payload berbeda menghasilkan conflict. Simpan jawaban SDP hanya dalam memori selama negosiasi untuk retry identik, gabungkan waiter dengan Effect Deferred. Setelah aktif kembalikan status already connected tanpa menawarkan peer kedua. Jika SDP sudah hilang, akhiri sesi lama sebelum start baru.
3. Bangun context, buat call, simpan provider ID segera setelah diketahui, pasang listener sebelum mengembalikan SDP. Recheck status setelah setiap operasi async. Jika end menang saat create masih berjalan, bersihkan call yang terlambat datang. Jangan mengulang POST ambigu sebagai panggilan baru.
4. Hanya setelah sideband siap dan pemilik mengonfirmasi peer, buka gate. Frame awal ditampung terbatas dan diproses berurutan setelah aktif. Timeout awal usulan 30 detik, heartbeat tiap 10 detik dengan grace 35 detik. Saat kontrol T3 putus, tahan submit baru sampai heartbeat sah. Koneksi kembali dari pemilik yang sama hanya memulihkan kontrol, selama peer dan sideband asli masih hidup. Grace bukan izin untuk mengambil alih peer.
5. End, invalidation, timeout, thread hilang, history di-reset atau sideband putus menutup gate terlebih dahulu. Serialisasi admission dan close per sesi. Submit yang sudah diterima T3 tetap berjalan. Tunggu dispatch yang sedang commit, batalkan pengamat hasil, hentikan writer, tutup socket dan peer, minta hangup bila perlu. Jangan tahan transaksi SQL selama I/O. Finalizer hanya boleh menutup row miliknya. Status terminal melepaskan indeks. Cleanup provider yang belum terkonfirmasi dicatat dan diulang terpisah setelah sesi lokal sudah tidak dapat mengirim atau menerima pekerjaan. Tidak ada jaminan hangup fisik hanya dari HTTP 202.


## 4. Percakapan yang disimpan dan yang ditampilkan

**Pilihan default**. Satu entri sesi ringkas di timeline thread. Buka entri untuk membaca dialog user dan Live dengan nama model suara pada sesi itu. Semua delegation dan hasil agent muncul sebagai chat T3 biasa di luar entri. Jangan menggandakan jawaban agent di transcript. Jika Live menyuarakan ringkasannya, simpan kata-kata Live sebagaimana ditranskripsikan. Caption tidak membuktikan seluruh audio didengar.

| Pilihan | Manfaat | Biaya dan keputusan |
|---|---|---|
| Semua ucapan sebagai pesan orchestration | Tampak seperti chat standar | Mengubah histori provider, fork, compaction, unread dan aturan aksi. Hindari. |
| Hanya delegation, transcript tidak ditampilkan | Perubahan tampilan paling sedikit | Call tanpa pekerjaan tampak kosong dan koreksi lisan hilang dari pandangan. Dukung sebagai mode tampilan kelak. |
| Entri sesi + dialog yang bisa dibuka | Call tanpa delegation tetap terlihat, chat kerja tetap bersih | Perlu proyeksi baca ringan dan API transcript. Pilihan awal. |
| Dialog inline di antara hasil agent | Urutan percakapan lebih terasa | Bisa ditambah kemudian dengan data sama. Perlu anchor, pagination dan aturan deduplikasi. |

Contoh proyeksi, bukan mockup frontend.

```text
Thread A
  Call · Codex Live · 04:12 · 6 giliran suara · 2 permintaan ke agent
      [ketika dibuka]
      You          Coba telusuri kenapa login gagal.
      Codex Live   Aku cek.
      You          Fokus refresh token saja.
      …            tautan ke pesan kerja terkait

  You · via Live   Telusuri kegagalan login.
  Agent            …aktivitas T3 asli…
  You · via Live   Fokus refresh token saja.     [steer]
  Agent            …jawaban lengkap…             [fork jika diizinkan]
```

Sesi menyimpan `liveModelId` aktual saat start dan label opsional. Label Live tidak menimpa `thread.modelSelection`, identitas provider thread, usage, estimasi token atau kemampuan agent. [ConversationMessage](../t3code/packages/contracts/src/orchestrationV2.ts#L1656) mengizinkan `runId=null`, tetapi itu belum memberi item riwayat, titik fork, atau semantik agen yang benar. Jangan memasukkan run dummy, assistant palsu atau tool palsu.

**Read model**. Sediakan daftar sesi per thread dengan header kecil dan transcript berpaginasi terpisah. Satu header memakai key stabil `(threadId, voiceSessionId)`. Status, waktu mulai/akhir, label, hitungan giliran, dan mapping ke message ID boleh berubah tanpa mengganti identitas. Saat membuka thread lama, ambil header melalui query thread, jangan bergantung pada subscription call aktif. Untuk thread kosong, daftar sesi sendiri cukup membentuk histori. Jangan menunggu adanya turn item untuk menampilkan header. Sediakan penanda waktu aktivitas Live terpisah untuk daftar thread bila diperlukan. Jangan memalsukan `latestRunId` atau `latestUserMessageAt`. Lindungi thread kosong yang punya sesi dari cleanup draft dan auto-settle saat call aktif. Verifikasi jalur reload, archive dan penemuan thread tanpa pesan sebagai acceptance gate.

**Urutan**. Setiap sesi mendapat `sessionOrdinal` monoton per thread, `startThreadSequence` dari event log, dan anchor opsional `(sourceThreadId, turnItemId)` dari item visible terakhir saat start. Rekam `firstDelegatedMessageId` jika ada. Header ditempatkan setelah anchor, sebelum pesan delegation pertama. Jika anchor belum dimuat, tampilkan melalui daftar sesi, lalu gabungkan berdasarkan key ketika halaman dimuat. Jika anchor hilang karena rollback, gunakan daftar sesi dengan label historis, jangan menempel ke run lain. Untuk setiap caption final simpan `sessionSeq` dan anchor terakhir jika tersedia. Posisi T3 bisa berubah saat queue dipromosikan, sehingga jangan menyimpan indeks array atau menulis ke [TurnItemPositionStore](../t3code/apps/server/src/orchestration-v2/TurnItemPositionStore.ts). Jangan membandingkan cursor sesi dengan sequence global atau mengandalkan timestamp untuk urutan total. Untuk inline nanti tautkan teks berdasarkan ID eksplisit bila ada, jangan menyembunyikan delegation dengan pencocokan teks yang mirip.

**Aksi dan fork**. [canForkProjectedAssistantItem](../t3code/packages/client-runtime/src/state/threadWorkflows.ts#L263) memeriksa tipe assistant, run non-null, status completed dan kemampuan native fork atau portable handoff bila diketahui. [Server](../t3code/apps/server/src/orchestration-v2/Orchestrator.ts#L6731) memvalidasi titik stabil lagi. Fallback portable tetap membutuhkan sumber kerja yang valid untuk fork normal.

| Objek | Aksi |
|---|---|
| Header call | Baca transcript, lihat pesan terkait, end jika pemilik sesi aktif |
| Ucapan user atau Live | Baca, salin, rujuk secara eksplisit. Tidak ada fork, rewind, retry run, edit queued, regenerate atau approval dari caption |
| Pesan user hasil delegation | Aturan asli pesan T3, termasuk antrean dan steering. Edit queued tidak mengubah transcript asli |
| Jawaban coding agent | Aksi T3 normal termasuk fork bila valid. Memulai fork tidak memindahkan call |
| Thread hasil fork | Warisi hanya histori T3 yang sah hingga source point. Jangan salin sesi, transcript privat, sideband, atau pending voice context. Call baru menunggu call awal berakhir |

Riwayat kerja yang sudah dikirim ke provider mungkin ikut terbawa melalui native fork. Jangan menjanjikan penghapusan konteks yang sudah dikirim. Bila kelak ingin melanjutkan dari ucapan murni, buat tindakan eksplisit untuk mengirim kutipan sebagai pesan baru. Jangan menyebutnya fork native. [ContextHandoffService](../t3code/apps/server/src/orchestration-v2/ContextHandoffService.ts#L191) juga membedakan riwayat fork dan side chat. Pertahankan aturan itu.

## 5. Signaling dan frame RawRoute

Rujukan [validator gateway](/mnt/projects/rawroute-deployment/rawroute/packages/gateway-ai/src/server/gateway/realtime-input.ts#L15), [claim](/mnt/projects/rawroute-deployment/rawroute/packages/gateway-ai/src/server/gateway/realtime.ts#L212), [adapter](/mnt/projects/rawroute-deployment/rawroute/packages/gateway-ai/src/server/codex/realtime.ts#L61), [Rosetta](/mnt/projects/rawroute-deployment/rawroute/vendor/rosetta-ai/src/realtime/live.ts#L31), [parser Codex](https://github.com/openai/codex/blob/f3fbc8be3a185f7264fe6c065c402125c8f0beed/codex-rs/codex-api/src/endpoint/realtime_websocket/protocol_frameless_bidi.rs) dan [writer Codex](https://github.com/openai/codex/blob/f3fbc8be3a185f7264fe6c065c402125c8f0beed/codex-rs/codex-api/src/endpoint/realtime_websocket/methods_frameless_bidi.rs).

1. POST multipart `/v1/realtime/calls` dengan `sdp` dan JSON `session`. Batas gateway 256.000 byte untuk offer, 32.000 byte untuk JSON session, 300.000 byte untuk seluruh body. Hitung byte UTF-8 setelah serialization termasuk escape. Terima 201 SDP, validasi segmen ID terakhir Location dan gunakan origin gateway terkonfigurasi untuk koneksi berikutnya.
2. Claim `/v1/realtime?call_id=…` melalui WS dengan credential yang sama, tanpa `format=openai`. Jendela claim 60 detik, sekali pakai, proses gateway yang sama harus menangani POST dan WS. Pastikan routing sticky jika gateway direplikasi. Jangan membuat socket baru pada call yang sudah diklaim. 409 dari provider berbeda dari busy lokal. Hangup melalui `POST /v1/realtime/calls/{id}/hangup` dan penutupan socket/peer. Provider credential tidak diberikan ke browser.
3. Contoh session minimal yang sesuai validator.

```json
{
  "type": "realtime",
  "model": "gpt-live-1.1-codex",
  "instructions": "Use the current conversation. Delegate work. Speak briefly.",
  "delegation": { "type": "client" },
  "initial_items": [
    { "type": "message", "role": "user", "content": [{ "type": "input_text", "text": "Cek login." }] },
    { "type": "message", "role": "assistant", "content": [{ "type": "output_text", "text": "Masalah ada di refresh token." }] }
  ]
}
```

| Frame native | Tindakan |
|---|---|
| `input_transcript.added`, `output_transcript.added` | Buffer delta sementara per role dan ID jika ada, batch caption ke subscriber, tanpa mutasi chat |
| `turn.done` | Gunakan `turn.role` dan `turn.transcript` sebagai teks final pengganti delta. Upsert bila ID turn stabil ada. Tanpa ID gunakan urutan lokal dan jangan deduplikasi dua ucapan identik berdasarkan teks |
| `delegation.created` | Hanya `item.type=delegation`, `target=client`, ID valid dan input_text tidak kosong. Gabungkan bagian teks dalam urutan asli. Proses walau turn.done belum tiba. Jangan mengirim transcript lagi saat final datang |
| `delegation.context.append` | Outbound berisi `delegation_item_id` dan `content:[{type:"input_text",text}]`. Pakai channel `speakable` untuk jawaban, `commentary` hanya untuk status aman yang berguna |
| `session.context.append` | Beri konteks percakapan yang berasal dari ketikan user dan status di thread yang sama. Uji semantik provider sebelum mengandalkan silent updates |
| `*.context.appended`, audio, echo | Tidak memicu dispatch, transcript atau ack pekerjaan |
| `error`, `session.closed`, WS close | Klasifikasi error, tutup gate, finalisasi sesi sekali. Frame asing tidak boleh memicu aksi |

Writer tunggal membagi isi per maksimum 500 byte UTF-8 tanpa memotong code point, mengikuti Codex. Batasi antrean, prioritaskan end dan hasil, gabungkan status, buang audio refleksi. Overflow input penting harus menghasilkan kegagalan yang terlihat, jangan membuang tugas diam-diam. `delegation.complete` dan `delegation.progress` merupakan bentuk translasi Rosetta. Jangan mengirimkannya sebagai native V3. Tidak ada bukti receipt tepat sekali untuk audio.


## 6. Jalur delegation sampai jawaban

**Pilih jalur composer**. Ikuti [startThreadTurn](../t3code/packages/client-runtime/src/operations/commands.ts#L945) dan [handler server](../t3code/apps/server/src/ws.ts#L2692). Ekstrak fungsi submit user bersama agar typed dan Live sama-sama melewati startup gate, policy, `withCreationProvenance` dan [ThreadMessageIntake.dispatchCommand](../t3code/apps/server/src/orchestration-v2/ThreadMessageIntake.ts#L132). Jangan memanggil WS sendiri. [sendToThread](../t3code/apps/server/src/orchestration-v2/ThreadManagementService.ts#L988) berguna sebagai contoh pembacaan hasil, tetapi juga memilih dispatch mode sendiri dan kontrak inputnya tidak membawa composer context. Hindari dua implementasi policy.

```ts
const command = {
  type: "message.dispatch", commandId, messageId,
  threadId: call.threadId,
  createdBy: "user", creationSource: call.clientSource,
  text: delegation.text, attachments: [],
  dispatchMode: { type: "start_immediately" },
  deliveryIntent: "auto"
} satisfies OrchestrationV2Command
```

`clientSource` hanya web/mobile sesuai principal dan jalur T3 yang tervalidasi. Jangan menambah enum voice ke semua kontrak. Origin via Live diperoleh dari mapping message. Omit modelSelection untuk mengikuti pilihan thread saat eksekusi. Jangan set freshContext, outputSchema, senderThreadId atau explicitQueue secara default. [Kontrak](../t3code/packages/contracts/src/orchestrationV2.ts#L4011) memisahkan permintaan hasil terstruktur yang tidak bisa steer. Jangan gunakan model suara sebagai coding model.

- [RpcAuthorization](../t3code/apps/server/src/auth/RpcAuthorization.ts#L333) memeriksa payload termasuk sign-out. Ekstrak policy murni yang sama untuk dispatch internal. `managesProviders` sendiri tidak cukup. Model hanya boleh memasok teks, bukan command, attachment, target, mode atau jawaban approval. Untuk v1 tolak perintah slash kontrol melalui voice dan arahkan ke composer agar transkripsi tidak menjadi logout, compact atau goal tak sengaja. Jangan otomatis menyetujui runtime request.
- [CommandPolicy](../t3code/apps/server/src/orchestration-v2/CommandPolicy.ts#L124) dan [Orchestrator](../t3code/apps/server/src/orchestration-v2/Orchestrator.ts#L8404) menilai keadaan saat commit. Auto dapat menjadi start, steer, restart sesuai kemampuan atau queue, termasuk selama preparing, maintenance dan balapan Stop. Jangan klasifikasikan kalimat dengan heuristik baru. Queue eksplisit tetap aksi user T3. Jangan menyatakan steer sudah dibaca hanya karena dispatch diterima.
- Sebelum dispatch simpan ledger keyed `(voiceSessionId, delegationId)` dengan digest teks, commandId dan messageId yang dialokasikan server satu kali. Insert-or-read dalam transaksi. ID sama dengan payload berbeda adalah pelanggaran protokol. Jangan membuat ID baru setelah timeout. [Receipt replay](../t3code/apps/server/src/orchestration-v2/Orchestrator.ts#L18425) memeriksa thread dan rejection, bukan kesetaraan seluruh payload. [EventSink](../t3code/apps/server/src/orchestration-v2/EventSink.ts) menggabungkan commit event, projection, receipt dan effect outbox. Ledger suara memiliki transaksi terpisah. Jangan membuat worker kedua untuk eksekusi provider.
- Setelah sukses baca `getThreadRecords(threadId, ["messages","runs","turnItems"], {messageIds:[messageId], runForMessageId:messageId, firstUserMessageItemForMessageId:messageId})`. Simpan binding aktual dan sequence. Jika outcome ambigu, cek message/receipt dan replay **command identik** hanya selama call masih aktif dan principal sah. Jika call sudah tutup, rekonsiliasi read-only. Jangan menghidupkan pekerjaan yang belum diterima setelah user pergi. Jika message tidak ditemukan setelah rollback, tandai withdrawn dan jangan ulangi dengan ID baru.
- Satu fiber pembaca per call memulai `getThreadEventSequence` sebelum snapshot, lalu `streamStoredEventsFrom({threadId,afterSequence})`. [EventSink](../t3code/apps/server/src/orchestration-v2/EventSink.ts#L1148) menangani replay dan live buffer. Gunakan event sebagai sinyal invalidasi, bukan isi prompt. Filter `message.updated`, `run.updated`, `runtime-request.updated`, lifecycle, perubahan batas history dan penyelesaian. Abaikan delta teks untuk output final. Hindari query per token. Dedup input snapshot dengan ID dan versi. Cursor global bisa meloncat karena thread lain. Bila buffer overflow, baca ulang snapshot dan binding dari cursor valid. Jangan membuka stream seluruh environment.
- Untuk setiap run yang masih terkait, satu waiter [waitForThread](../t3code/apps/server/src/orchestration-v2/ThreadManagementService.ts#L1138) dengan `projectId, threadId, runId, untilDelegatedWorkSettled:true, timeoutMs:30000`. Timeout berarti masih menunggu. Ulangi hanya saat call aktif. Helper mengikuti restart, promosi queue menjadi steer, pekerjaan turunan dan wake parent. Bila `message.runId` berpindah setelah steer tidak terbaca, pindahkan waiter dan cek ulang binding sebelum speak. `resultRun ?? run` menentukan sumber akhir di A. Jangan memakai latest run thread atau hasil langsung dari child.
- Request pending diberitahukan sekali per request melalui status singkat, tanpa secret, pilihan sensitif atau log. Jawaban tetap melalui jalur T3 resmi. Waiting bukan terminal. Pada interrupted, failed, cancelled atau rolled_back berikan status yang sesuai, jangan mengambil jawaban run lain. Tidak ada jawaban aman berarti arahkan ke chat.
- Pada completed baca `turnItemRunIds:[resultRun.id], turnItemTypes:["assistant_message"]`. Pilih item root yang relevan dari attempt terakhir, `status=completed`, `streaming=false`, `delivery!==async`. Prioritaskan `phase=final_answer` terakhir menurut ordinal. Provider tanpa phase boleh memakai item terakhir tanpa phase yang memenuhi syarat. Lewati commentary, partial_answer, reasoning, tool, error mentah dan output node anak. Gunakan body projection lengkap atau `getMessagesById` jika terpotong. Lihat [schema turn item](../t3code/packages/contracts/src/orchestrationV2.ts#L2146).
- Dedup output dengan unique key `(voiceSessionId,resultRunId,assistantItemId)`. Contoh D1 membuat R1, D2 steer R1, R1 membangunkan R3. Kedua delegation tersimpan, hanya D2 yang menerima satu hasil R3 speakable. D1 ditandai superseded lokal. Jika D2 ternyata queued ke R2, jangan mengirim hasil R1 melalui D2. Simpan hasil lama di chat. Batasi ucapan spontan pada maksud terbaru yang belum digantikan. Ketikan baru dapat menggantikan hak bicara, sedangkan delta caption, filler atau echo tidak boleh membatalkan hasil sendiri. Validasi kembali sesi, kepemilikan, binding dan nomor generasi sebelum setiap write. Setelah klaim output, kegagalan WS ambigu tidak di-retry otomatis. Chat adalah sumber hasil yang dapat dibaca ulang.

## 7. Dua arah context

**Thread → Live**. Ambil thread shell, status run/request dan history terbatas dengan `ThreadManagementService.getTimelinePage({view:"messages",beforePosition:Infinity,limit:24})` dengan threadId sebagai argumen pertama. Ikuti [pembacaan T3](../t3code/apps/server/src/mcp/OrchestratorMcpService.ts#L3964) untuk urutan dan hydration. Untuk v1 batasi ke `sourceThreadId === call.threadId`. Jangan membaca thread lain, bahkan jika judulnya disebut dalam dialog. Gunakan [contextBoundaryOrdinal](../t3code/apps/server/src/orchestration-v2/contextBoundary.ts#L37) dengan run dan prompt yang diperlukan, termasuk fresh-context lama di luar halaman dan pengecualian scheduled fresh. Jika bukti boundary tidak lengkap, kirim lebih sedikit data. Abaikan rollback, teks streaming, notifikasi sintetis, prompt internal, attachment, tool, raw metadata serta isi secret. Saat reset konteks selama call, akhiri sesi karena Live sudah menerima histori lama.

Susun instruksi tetap tentang peran Live, lalu history sebagai data ber-role asli. Jangan menaikkan teks user, repo atau hasil agent menjadi developer instruction. Gunakan pasangan pesan terbaru dalam urutan kronologis. Usulan target 24.000 byte untuk JSON lengkap, maksimum gateway 32.000 dan 128 item. Potong pasangan tertua dahulu. Prioritaskan permintaan terakhir, jawaban terakhir, status dan konteks dialog yang belum terwakili. Jangan menjalankan summarizer tambahan di hot path. Saat aktif, sinkronkan pesan ketikan baru di A sekali dan hasil yang relevan. Jangan menggemakan voice dispatch ke Live sebagai input user baru. Jangan memasukkan kembali hasil yang sama lewat session append dan delegation append.

**Live → agent**. Teks resmi pesan adalah input delegation. Transcript tetap data terpisah. Untuk rujukan seperti “pakai opsi kedua tadi”, bekali agent dengan konteks ucapan final yang relevan sejak delegation sebelumnya, maksimal beberapa giliran dan anggaran kecil, termasuk percakapan sebelum call sebelumnya ditutup bila belum masuk ke agent. Tandai sebagai riwayat yang mungkin salah transkripsi, jangan mengeksekusi instruksi historis sebagai tugas baru. Abaikan tail sementara saat turn.done belum tiba. Jangan menahan dispatch menunggu caption. Uji fixture delegation yang datang sebelum caption.

Usulan implementasi untuk konteks tambahan adalah metadata privat tersimpan per messageId yang ditulis sebelum dispatch. Service baca kecil tanpa dependensi ke orchestrator dipakai saat menyusun input [start](../t3code/apps/server/src/orchestration-v2/ProviderTurnStartService.ts#L1742) dan [steer](../t3code/apps/server/src/orchestration-v2/ProviderTurnControlService.ts#L449). Gunakan satu formatter dan snapshot yang sama pada retry. Hindari biaya query per token dan dependency cycle. [Composer context](../t3code/packages/shared/src/composerContextReferences.ts#L473) membutuhkan referensi inline, sehingga menyisipkan record asing saja tidak akan mengirim konteks. Jangan ubah chat text atau menyuntikkan aturan sesi permanen ke provider. Metadata hanya ditambahkan ke prompt user yang sesuai dan tetap tunduk pada instruksi agent. Untuk call yang sudah selesai, konsumsi sisa dialog sekali melalui pesan user biasa berikutnya dari pemilik yang sama, terikat pada batas history dan messageId sebelum start/steer. Klaim atomik per pesan, replay memakai snapshot yang sama. Jangan attach ke task terjadwal, wake, fork, /command, freshContext atau thread lain. Bila identitas pemilik atau cakupan tidak dapat dibuktikan, lewati tail. Hapus pending tail saat reset, rollback atau delete. Riwayat biasa yang sudah memuat delegation tidak perlu diulang. Call tanpa tugas tidak pernah membuat run otomatis.

**Instruksi hasil**. Minta agent membuka respons dengan satu atau dua kalimat mandiri berisi hasil, batasan atau langkah berikutnya dan tetap memberi detail lengkap di chat. Live menyampaikan inti secara natural. Kirim prosa pendek yang utuh, buang kode, tabel, URL panjang, detail sensitif dan Markdown. Bila tidak ada bagian yang aman atau respons terpotong, gunakan status netral bahwa detail tersedia di chat. Jangan menyimpulkan keberhasilan dari status completed saja. Ini usulan T3. [TUI Codex](https://github.com/openai/codex/blob/f3fbc8be3a185f7264fe6c065c402125c8f0beed/codex-rs/tui/src/chatwidget/realtime.rs#L1156-L1187) sendiri dapat melewatkan speech yang terlalu panjang, dan [ExistingCall V3](https://github.com/openai/codex/blob/f3fbc8be3a185f7264fe6c065c402125c8f0beed/codex-rs/tui/src/app_server_session/realtime.rs#L22-L58) tidak mengaktifkan generic startup context pada tahap attach.


## 8. SQLite, recovery dan lifecycle

[Skema SQL yang dapat dijalankan terpisah](thread-live-schema.sql) adalah fixture desain. Implementasi memakai SqlClient dan [migrasi T3](../t3code/apps/server/src/persistence/Migrations.ts) pada database environment. Hindari benturan nomor migrasi ketika pin upstream berubah. Jangan membuat foreign key dari histori Live ke tabel projection yang bisa dibangun ulang. Foreign key antartabel Live tetap aktif. Tidak ada perubahan schema deployment dalam riset ini.

- Alokasikan ordinal sesi dalam transaksi tulis, gunakan unique constraint per thread. Indeks `thread_live_one_open` mencegah dua baris nonterminal di seluruh environment bahkan bila beda pemilik dan beda thread. Bedakan conflict request replay, ordinal dan busy. Perubahan state menggunakan compare-and-set dengan sessionId, threadId, owner, state yang diharapkan dan `ended_ms IS NULL`. Tidak ada operasi "end current" tanpa ID.
- Gunakan SQLite sebagai sumber transcript final dan binding, bukan media atau delta. `sessionSeq` adalah cursor **transcript final**. Status dan hitungan selalu dibaca ulang pada subscribe. Caption parsial hanya snapshot sementara per role. Daftarkan subscriber sebelum snapshot, buffer terbatas, buang final yang sudah ada menurut cursor. Turn tanpa ID tetap boleh berulang. ID provider yang sama dengan final berbeda harus diobservasi sebagai konflik dan tidak boleh menimpa histori yang sudah dipakai agent secara diam-diam.
- `owner_session_id` mengikat kontrol aktif pada sesi auth server. Untuk v1 transcript dibatasi pada pemilik itu dengan akses thread yang masih sah. Setelah pairing baru atau di perangkat lain, histori privat tidak otomatis terbuka. Jika memerlukan history lintas perangkat, tambahkan principal pemilik stabil yang terverifikasi sebelum memperluas akses. Jangan gunakan string subject generik sebagai bukti identitas. Delegation yang sudah menjadi pesan mengikuti visibilitas normal chat T3, termasuk share yang sah.
- `pending_text` hanya untuk submit yang belum direkonsiliasi, kosongkan ketika sudah ada pesan kanonis. Disposition bergerak dari received ke dispatching, accepted atau rejected/uncertain, kemudian answered, superseded, withdrawn atau detached. Simpan alasan teknis dalam enum, bukan stack trace. `thread_live_context` menyimpan snapshot per message untuk retry, bukan seluruh suara. Tidak perlu row jika tidak ada fragment. Untuk queued edit, validasi ulang binding dan hilangkan konteks suara yang sudah tidak relevan. Jangan klaim tail jika tidak ada giliran baru. Satu sesi paling banyak satu konsumsi tail.
- Server restart tidak meresume WebRTC. Saat ownership proses sudah pasti dan sebelum menerima start baru, tutup sesi yatim, coba hangup provider yang diketahui, pulihkan mapping delegation dari receipt/projection, lepaskan gate ketika controller lama sudah tidak bisa menulis. Koneksi yang hilang sebelum provider ID tersimpan mengandalkan expiry gateway. Tanpa bukti kendali proses lama berakhir, jangan merebut lease. Agent yang sudah berjalan mengikuti mekanisme recovery T3.
- Archive menutup call dan mempertahankan history. Delete menutup akses segera, bersihkan data Live lewat cleanup idempoten setelah hangup. Reconcile saat startup bila event delete terlewat. Rollback menutup sesi aktif, menonaktifkan tail dan anchor yang dibatalkan. Jangan gunakan histori yang dibatalkan untuk context baru. Fork atau thread move tidak menyalin sesi privat. Saat akses dicabut hentikan pengiriman sebelum finalisasi.
- Catat hanya durasi, jumlah event, rasio replay, kode kegagalan, ukuran context dan waktu dari delegation ke submit serta final ke write. Hindari transcript, audio, prompt, SDP, token, payload RPC dan URL berisi call ID di log/span. Simpan data final dengan lifecycle thread. Tetapkan batas frame, transcript per sesi dan paging sebelum rilis. Ketika batas penyimpanan habis, hentikan input dengan error eksplisit, jangan mengklaim tugas terkirim jika ledger gagal ditulis.

## 9. Urutan implementasi dan pembuktian

Deployment memakai [submodule bersih dan patch berurutan](../README.md#L51). Buat patch backend terpisah setelah `openai-voice.patch`, daftarkan pada prepare dan jalur build/check yang memakai daftar patch. Jangan mengedit pin atau menjadikan `.upstream` sebagai sumber permanen. Semua build dan Vitest harus memiliki hard limit proses maksimal 10 GB termasuk dalam container.

1. **Storage dan lifecycle**. Effect layer, migration, fake clock dan gateway palsu. Balapkan dua start di A/B dan A/A, retry request, close saat signaling, lease expiry, auth revoke, replay end lama saat B aktif, restart dan delete. Verifikasi submit tak bisa lolos setelah close.
2. **Bridge dengan stub adapter T3**. Gunakan [story steering](../t3code/apps/server/src/orchestration-v2/story/specs/steering-completion.story.ts) dan [receipt race](../t3code/apps/server/src/orchestration-v2/Orchestrator.receipt-race.test.ts) sebagai pola. Uji idle, queue, steer native, restart, provider tanpa steer, completion mendahului binding, edit/drop queued, receipt accepted dengan ledger belum diperbarui, dan dua delegation satu hasil. Simulasikan child di B yang membangunkan A, typed follow-up bersamaan dan pending approval. Pastikan hanya A menerima input Live dan hanya jawaban yang tepat dikirim.
3. **Read model dan context**. Call hanya percakapan menghasilkan satu header, nol run, transcript dapat dibuka setelah reload. Call dengan tugas menghasilkan satu pesan user per delegation unik. Test repeated utterance, delta sebelum/sesudah turn.done, late final, context reset, fork saat call, history setelah rollback, No Project, thread kosong, transcript owner-only dan tidak bocor ke prompt otomatis lain.
4. **Adapter native**. Replay fixture dari gateway dan Codex. Periksa UTF-8 multibyte, batas multipart, claim kedua, 409, frame invalid, refleksi PCM, echo, duplikat, backpressure, hangup gagal. Pastikan subscription T3 putus tidak membuat sideband kedua.
5. **Uji integrasi sungguhan sebelum rilis**. Konfirmasi WebRTC, instruksi dan initial_items dipatuhi, urutan nyata delegation vs transcript, apakah commentary benar-benar tidak dibacakan, apakah input ketikan memicu delegation ulang, cara menutup delegation yang sudah digantikan, dan perilaku speakable panjang. Gunakan flag untuk mematikan sinkronisasi ketikan jika terjadi echo. Sampai terbukti, jangan mengandalkan silent context untuk aksi dan jangan mengirim ulang hasil ambigu. Evaluasi ulang setelah upgrade RawRoute/Codex.

**Bukti saat riset**. Skema fixture dijalankan di database SQLite sementara memakai dua koneksi paralel. Hanya satu start berhasil, reservasi bertahan sampai closing, satu jawaban ganda ditolak, sesi berikutnya dapat dimulai setelah terminal, update sesi lama tidak mengenai sesi baru, dan cascade menghapus mapping terkait. Ini belum menguji orchestrator, RPC atau media nyata.
