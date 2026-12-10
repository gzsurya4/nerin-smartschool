/**
 * Nerin Smartschool - fungsi server Vercel untuk Generator Modul Ajar (Gemini).
 *
 * Kunci API Gemini hanya disimpan di server (Environment Variables Vercel), tidak pernah di HTML.
 * Alur keamanan:
 *   1. Klien mengirim ID token Firebase (Authorization: Bearer ...).
 *   2. Token diverifikasi ke Identity Toolkit (accounts:lookup).
 *   3. Sesi (sessions/{uid}) dan akun (users/{id}) dibaca lewat Firestore REST DENGAN token pengguna,
 *      sehingga aturan Firestore tetap berlaku. Hanya akun ber-peran guru yang diizinkan.
 *   4. Kuota harian dicatat di modulKuota/{userId_tanggal} (aturan Firestore menjaga agar hanya bisa naik dan <= batas).
 *   5. Prompt disusun DI SERVER dari isian terstruktur, jadi endpoint ini tidak bisa dipakai sebagai proxy AI bebas.
 *
 * Environment Variables (Vercel > Settings > Environment Variables):
 *   GEMINI_API_KEY        (wajib)  kunci API Gemini
 *   FIREBASE_API_KEY      (wajib)  apiKey pada firebaseConfig
 *   FIREBASE_PROJECT_ID   (wajib)  projectId pada firebaseConfig
 *   GEMINI_MODEL          (opsional) default: gemini-2.5-flash
 *   MODUL_LIMIT_HARIAN    (opsional) batas panggilan per guru per hari, default 40 (maks 40 sesuai aturan Firestore)
 *   ALLOW_ORIGIN          (opsional) asal yang diizinkan (CORS), default * (isi domain Anda bila di-host terpisah)
 */
'use strict';

const JENIS = {
  modul: { bagian: 4, maxTok: [0, 4096, 8192, 8192, 8192] },
  atp: { bagian: 1, maxTok: [0, 12000] },
  kktp: { bagian: 1, maxTok: [0, 12000] },
  lkpd: { bagian: 1, maxTok: [0, 8192] },
  rubrik: { bagian: 1, maxTok: [0, 8192] },
  bahan: { bagian: 1, maxTok: [0, 12000] },
  prota: { bagian: 1, maxTok: [0, 12000] },
  promes: { bagian: 1, maxTok: [0, 8192] },
  soal: { bagian: 2, maxTok: [0, 12000, 8192] },
};
const MODEL_OK = ['Sesuai rekomendasi AI', 'Problem Based Learning (PBL)', 'Project Based Learning (PjBL)', 'Discovery Learning', 'Inquiry Learning', 'Cooperative Learning', 'Direct Instruction'];
const PENDEKATAN_OK = ['Kurikulum Merdeka', 'Pembelajaran Mendalam'];
const LEVEL_OK = ['Campuran (LOTS, MOTS, HOTS)', 'Dominan HOTS', 'Dasar (LOTS)'];
const ASESMEN_OK = ['Sumatif lingkup materi', 'Formatif', 'Asesmen Tengah Semester', 'Asesmen Akhir Semester'];

const cut = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim().slice(0, n);
const int = (v, a, b, d) => { const x = parseInt(v, 10); return x >= a && x <= b ? x : d; };

function bersihkan(b) {
  const jenis = JENIS[b.jenis] ? b.jenis : 'modul';
  const o = {
    jenis, bagian: int(b.bagian, 1, JENIS[jenis].bagian, 0),
    mapel: cut(b.mapel, 80), kelas: cut(b.kelas, 30), fase: /^[A-F]$/.test(b.fase) ? b.fase : 'E',
    topik: cut(b.topik, 200), cp: cut(b.cp, 1500), catatan: cut(b.catatan, 600), daftar: cut(b.daftar, 2500),
    jpPer: int(b.jpPer, 1, 8, 2), menitJp: int(b.menitJp, 30, 60, 45), pertemuan: int(b.pertemuan, 1, 8, 2),
    jpMinggu: int(b.jpMinggu, 1, 12, 3), pekan: int(b.pekan, 1, 45, 36), pekan1: int(b.pekan1, 1, 30, 18), pekan2: int(b.pekan2, 1, 30, 18), tidakEfektif: int(b.tidakEfektif, 0, 30, 0),
    semester: b.semester === 'Genap' ? 'Genap' : 'Ganjil', tahunAjaran: cut(b.tahunAjaran, 20),
    nPG: int(b.nPG, 0, 30, 10), nUraian: int(b.nUraian, 0, 10, 3), opsi: int(b.opsi, 4, 5, 4),
    level: LEVEL_OK.includes(b.level) ? b.level : LEVEL_OK[0], jenisAsesmen: ASESMEN_OK.includes(b.jenisAsesmen) ? b.jenisAsesmen : ASESMEN_OK[0],
    model: MODEL_OK.includes(b.model) ? b.model : MODEL_OK[0], pendekatan: PENDEKATAN_OK.includes(b.pendekatan) ? b.pendekatan : PENDEKATAN_OK[0],
    bentuk: cut(b.bentuk, 60), nKrit: int(b.nKrit, 3, 8, 5),
    kktp: int(b.kktp, 1, 99, 0), kmin: int(b.kmin, 2, 99, 0), kmax: int(b.kmax, 2, 99, 0),
    sekolah: cut(b.sekolah, 100), penyusun: cut(b.penyusun, 100), konteks: cut(b.konteks, 3000),
  };
  if (!o.bagian) throw Object.assign(new Error('Bagian dokumen tidak valid.'), { status: 400 });
  if (!o.mapel) throw Object.assign(new Error('Mata pelajaran wajib diisi.'), { status: 400 });
  if (['modul', 'soal', 'lkpd', 'rubrik', 'bahan'].includes(jenis) && !o.topik) throw Object.assign(new Error('Topik wajib diisi.'), { status: 400 });
  if (jenis === 'kktp' && !(o.kktp > 0 && o.kmin > o.kktp && o.kmax >= o.kmin)) throw Object.assign(new Error('Nilai KKTP sekolah tidak valid.'), { status: 400 });
  if (jenis === 'soal' && o.nPG + o.nUraian < 1) throw Object.assign(new Error('Jumlah soal minimal 1.'), { status: 400 });
  return o;
}

function susunPrompt(o) {
  const profil = o.pendekatan === 'Pembelajaran Mendalam'
    ? 'delapan dimensi Profil Lulusan (Keimanan dan Ketakwaan terhadap Tuhan YME, Kewargaan, Penalaran Kritis, Kreativitas, Kolaborasi, Kemandirian, Kesehatan, Komunikasi) dan prinsip pembelajaran mendalam yang berkesadaran (mindful), bermakna (meaningful), dan menggembirakan (joyful)'
    : 'dimensi Profil Pelajar Pancasila';
  const sys = 'Anda adalah pakar kurikulum dan pengembang perangkat ajar untuk guru SMA di Indonesia. Tulis dalam Bahasa Indonesia baku yang jelas dan praktis. ' +
    'Gunakan HANYA format Markdown sederhana: judul (#, ##, ###), daftar berpoin (-), daftar bernomor (1.), teks tebal (**teks**), dan tabel pipa (| a | b |) dengan baris pemisah. ' +
    'Tulis rumus dan simbol dengan teks biasa (mis. x^2, a/b, akar(x)), tanpa LaTeX, tanpa blok kode, tanpa HTML, tanpa emoji. Di dalam sel tabel jangan memakai karakter | maupun baris baru. ' +
    'Jangan mengarang sumber, kutipan, tautan, atau data statistik; bila perlu rujukan, sebutkan jenis sumber yang disarankan saja. Jangan menambahkan kalimat pembuka atau penutup di luar isi dokumen.';
  const dasar = 'Mata pelajaran: ' + o.mapel + '\nKelas/Fase: ' + o.kelas + ' / Fase ' + o.fase +
    (o.topik ? '\nTopik/materi pokok: ' + o.topik : '') +
    (o.cp ? '\nCapaian Pembelajaran (dari guru): ' + o.cp : '\nCapaian Pembelajaran: tidak diberikan, rumuskan yang sesuai dengan Capaian Pembelajaran resmi mata pelajaran ini pada fase tersebut') +
    (o.catatan ? '\nCatatan guru: ' + o.catatan : '');
  const ctx = o.konteks ? '\n\nKonteks dari bagian sebelumnya (jaga konsistensi, jangan diulang):\n' + o.konteks : '';
  let tugas = '';
  if (o.jenis === 'modul') {
    const ident = dasar + '\nAlokasi: ' + o.pertemuan + ' pertemuan, @ ' + o.jpPer + ' JP, 1 JP = ' + o.menitJp + ' menit (total ' + (o.pertemuan * o.jpPer) + ' JP)' +
      '\nModel pembelajaran: ' + o.model + '\nPendekatan kurikulum: ' + o.pendekatan + ' (rujuk ' + profil + ')';
    const T = {
      1: '# Modul Ajar: ' + o.topik + '\n\nSusun bagian berikut secara lengkap:\n## A. Informasi Umum\n- Tabel identitas modul (penyusun: ' + (o.penyusun || '-') + ', satuan pendidikan: ' + (o.sekolah || '-') + ', mapel, fase/kelas, alokasi waktu, tahun penyusunan dibiarkan "....").\n- Kompetensi awal\n- Dimensi profil yang dikembangkan (pilih yang paling relevan, beri alasan satu kalimat)\n- Sarana dan prasarana\n- Target peserta didik (reguler, kesulitan belajar, pencapaian tinggi)\n- Model pembelajaran yang dipakai dan alasan singkat\n## B. Komponen Inti\n### Tujuan Pembelajaran (3-5 butir terukur dengan kata kerja operasional)\n### Pemahaman Bermakna\n### Pertanyaan Pemantik\n### Persiapan Pembelajaran',
      2: '## C. Kegiatan Pembelajaran\nUntuk SETIAP pertemuan (1 sampai ' + o.pertemuan + ') buat subjudul "### Pertemuan N: (judul kegiatan)" berisi: tujuan pertemuan, lalu kegiatan Pendahuluan, Inti (uraikan sesuai sintaks model ' + o.model + ', sebut aktivitas guru dan siswa), dan Penutup, masing-masing dengan perkiraan menit; total menit tiap pertemuan harus ' + (o.jpPer * o.menitJp) + '. Sertakan strategi diferensiasi (konten, proses, produk) dan catatan integrasi dimensi profil. Pastikan alur antarpertemuan berurutan dan konkret.',
      3: '## D. Asesmen\nBuat: ### Asesmen Diagnostik (3-5 pertanyaan beserta cara menindaklanjuti), ### Asesmen Formatif (teknik dan instrumen), ### Asesmen Sumatif dengan 5 soal pilihan ganda (4 opsi, beri kunci jawaban) dan 3 soal uraian (beri pedoman penskoran) yang selaras dengan tujuan pembelajaran, ### Rubrik Penilaian dalam tabel (kriteria x tingkat Sangat Baik/Baik/Cukup/Perlu Bimbingan) untuk produk atau kinerja, dan ### Pedoman Pengolahan Nilai.',
      4: '## E. Lampiran\nBuat: ### Lembar Kerja Peserta Didik (LKPD) siap pakai dengan petunjuk, langkah kerja, dan pertanyaan, ### Ringkasan Bahan Bacaan untuk Guru dan Siswa (materi inti, padat dan akurat), ### Pengayaan dan Remedial, ### Refleksi Guru dan Peserta Didik (pertanyaan refleksi), ### Glosarium (5-8 istilah), ### Saran Sumber Belajar (jenis sumber saja, tanpa tautan).',
    };
    return { sys, user: ident + ctx + '\n\nTugas:\n' + T[o.bagian] };
  }
  if (o.jenis === 'atp') {
    const total = o.jpMinggu * o.pekan;
    tugas = dasar + '\nAlokasi: ' + o.jpMinggu + ' JP per pekan x ' + o.pekan + ' pekan efektif = ' + total + ' JP per tahun ajaran (fase ' + o.fase + (o.fase === 'F' ? ': untuk kelas XI dan XII, alokasikan alur untuk kelas ' + o.kelas + ' saja' : ': kelas X') + ')\nPendekatan kurikulum: ' + o.pendekatan + ' (rujuk ' + profil + ')\n\nTugas:\n# Alur Tujuan Pembelajaran (ATP)\nBuat satu tabel utama dengan kolom persis: | No | Elemen / Konten | Capaian Pembelajaran | Tujuan Pembelajaran | Materi Pokok | Alokasi (JP) | Dimensi Profil | Asesmen |. Susun 10 sampai 18 baris tujuan pembelajaran yang berurutan secara logis (dari konsep dasar ke kompleks) dan terukur (kata kerja operasional). Jumlah seluruh Alokasi (JP) harus mendekati ' + total + ' JP (sisakan sekitar 10 persen untuk asesmen dan cadangan, tuliskan sebagai baris tersendiri). Setelah tabel, tulis satu baris "Total alokasi: N JP" lalu ringkasan "## Catatan Penggunaan" (3-5 poin: prasyarat, keterkaitan antartujuan, saran asesmen).';
  } else if (o.jenis === 'lkpd') {
    tugas = dasar + '\nModel pembelajaran: ' + o.model + '\nPendekatan kurikulum: ' + o.pendekatan + ' (rujuk ' + profil + ')\n\nTugas:\n# LKPD: ' + o.topik + '\nSusun Lembar Kerja Peserta Didik yang siap dicetak untuk kelas ' + o.kelas + ': baris identitas (Nama, Kelas, Kelompok, Tanggal) yang dikosongkan dengan titik-titik, ## Tujuan Pembelajaran, ## Petunjuk Pengerjaan, ## Alat dan Bahan (hanya bila perlu), ## Stimulus (masalah atau fenomena kontekstual), 3 sampai 5 kegiatan bertahap bernomor yang mengikuti sintaks model ' + o.model + ' dengan pertanyaan pemandu dan tabel isian (tabel hanya berisi sel kosong untuk diisi siswa), ## Latihan (3 sampai 5 soal, sebagian HOTS), ## Refleksi (2 sampai 3 pertanyaan), lalu di bagian paling akhir ## Pedoman Jawaban untuk Guru (kunci atau contoh jawaban tiap kegiatan dan latihan).';
  } else if (o.jenis === 'bahan') {
    tugas = dasar + '\n\nTugas:\n# Bahan Ajar: ' + o.topik + '\nSusun bahan ajar yang akurat dan padat untuk siswa kelas ' + o.kelas + ' dengan bagian: ## Peta Konsep (daftar bertingkat), ## Uraian Materi (beberapa subjudul ###, definisi, penjelasan, contoh kontekstual), ## Contoh dan Pembahasan (3 contoh soal atau kasus beserta langkah penyelesaian), ## Rangkuman, ## Latihan Mandiri (5 soal beserta kunci jawaban singkat), ## Poin-poin Slide Presentasi (6 sampai 10 slide, tiap slide berupa judul dan 3 butir ringkas), ## Glosarium (5 sampai 8 istilah), ## Rujukan yang Disarankan (jenis sumber saja, tanpa judul atau tautan karangan). Pastikan konsep dan rumus benar.';
  } else if (o.jenis === 'rubrik') {
    const kj = o.kktp && o.kmin > o.kktp && o.kmax >= o.kmin ? ' Sertakan ## Konversi Nilai ke Predikat berupa tabel | Nilai | Predikat | Keterangan | dengan persis: D (Belum Tuntas) nilai di bawah ' + o.kktp + '; C (Tuntas dengan Cukup) ' + o.kktp + ' sampai ' + (o.kmin - 1) + '; B (Tuntas dengan Baik) ' + o.kmin + ' sampai ' + o.kmax + '; A (Tuntas dengan Amat Baik) ' + (o.kmax + 1) + ' sampai 100.' : '';
    tugas = dasar + '\nBentuk penilaian: ' + (o.bentuk || 'Produk / proyek') + '\nJumlah kriteria: ' + o.nKrit + '\n\nTugas:\n# Rubrik Penilaian: ' + o.topik + '\nBuat SATU tabel rubrik dengan kolom persis: | Kriteria | Skor 4 (Sangat Baik) | Skor 3 (Baik) | Skor 2 (Cukup) | Skor 1 (Perlu Bimbingan) | Bobot |, dengan tepat ' + o.nKrit + ' baris kriteria; deskriptor tiap level spesifik, dapat diamati, dan berjenjang. Lalu ## Pedoman Penskoran (skor maksimal dihitung dari bobot dan rumus nilai = skor perolehan / skor maksimal x 100).' + kj + ' Terakhir ## Lembar Penilaian berupa tabel kosong | No | Nama Siswa | (satu kolom per kriteria: K1 dan seterusnya) | Jumlah | Nilai | Predikat | dengan 5 baris kosong, dan satu baris keterangan arti K1 sampai K' + o.nKrit + '.';
  } else if (o.jenis === 'kktp') {
    const ranah = 'Predikat D (Belum Tuntas): nilai di bawah ' + o.kktp + '; Predikat C (Tuntas dengan Cukup): ' + o.kktp + ' sampai ' + (o.kmin - 1) + '; Predikat B (Tuntas dengan Baik): ' + o.kmin + ' sampai ' + o.kmax + '; Predikat A (Tuntas dengan Amat Baik): ' + (o.kmax + 1) + ' sampai 100.';
    tugas = dasar + '\nSemester: ' + o.semester + (o.tahunAjaran ? ' (tahun ajaran ' + o.tahunAjaran + ')' : '') + '\nKKTP sekolah (batas tuntas): ' + o.kktp + '. ' + ranah +
      (o.daftar ? '\n\nDaftar tujuan pembelajaran dari guru (pakai persis, urutan dan redaksinya jangan diubah):\n' + o.daftar : '') +
      '\n\nTugas:\n# Kriteria Ketercapaian Tujuan Pembelajaran (KKTP)\nBuat SATU tabel dengan kolom persis: | No | Tujuan Pembelajaran | Belum Tuntas (< ' + o.kktp + ') | Tuntas dengan Cukup (' + o.kktp + ' - ' + (o.kmin - 1) + ') | Tuntas dengan Baik (' + o.kmin + ' - ' + o.kmax + ') | Tuntas dengan Amat Baik (' + (o.kmax + 1) + ' - 100) | Teknik Asesmen |. ' +
      (o.daftar ? 'Satu baris untuk setiap tujuan dari guru.' : 'Rumuskan 6 sampai 10 tujuan pembelajaran yang sesuai Capaian Pembelajaran dan topik, berurutan sesuai alur belajar.') +
      ' Tiap sel level berisi deskripsi kriteria yang spesifik, dapat diamati, dan berjenjang: Belum Tuntas menggambarkan capaian yang belum memenuhi, Cukup memenuhi kriteria minimal, Baik memenuhi dengan tepat dan mandiri, Amat Baik melampaui dengan menganalisis, mengevaluasi, atau mengaitkan pada konteks baru. Jangan menulis angka rentang selain yang diberikan. Kolom Teknik Asesmen berisi teknik (mis. tes tertulis, observasi, produk, unjuk kerja). ' +
      'Setelah tabel tulis "## Catatan Penggunaan" berisi tiga butir: cara menentukan ketuntasan berdasarkan KKTP ' + o.kktp + ', tindak lanjut remedial bagi yang Belum Tuntas, dan pengayaan bagi yang Amat Baik.';
  } else if (o.jenis === 'prota') {
    tugas = dasar + '\nAlokasi: ' + o.jpMinggu + ' JP per pekan; Semester 1 = ' + o.pekan1 + ' pekan efektif (' + (o.jpMinggu * o.pekan1) + ' JP); Semester 2 = ' + o.pekan2 + ' pekan efektif (' + (o.jpMinggu * o.pekan2) + ' JP)' +
      (o.daftar ? '\n\nDaftar tujuan/materi dari guru (urutan dan cakupannya HARUS dipakai, alokasikan JP-nya):\n' + o.daftar : '') +
      '\n\nTugas:\n# Program Tahunan (Prota)\nBuat tabel dengan kolom persis: | Semester | No | Tujuan Pembelajaran / Materi | Alokasi (JP) | Keterangan |. Kolom Semester diisi 1 atau 2 pada setiap baris. Penomoran No dimulai ulang pada tiap semester. Sertakan baris untuk "Asesmen Tengah Semester", "Asesmen Akhir Semester", dan "Cadangan / Remedial / Pengayaan" pada tiap semester. Jumlah Alokasi (JP) semester 1 harus tepat ' + (o.jpMinggu * o.pekan1) + ' dan semester 2 tepat ' + (o.jpMinggu * o.pekan2) + '. Isi kolom Alokasi hanya dengan angka. Setelah tabel, tulis dua baris "Total JP Semester 1: N" dan "Total JP Semester 2: N".';
  } else if (o.jenis === 'promes') {
    const jp = o.jpMinggu * Math.max(1, o.pekan - o.tidakEfektif);
    tugas = dasar + '\nSemester: ' + o.semester + (o.tahunAjaran ? ' (tahun ajaran ' + o.tahunAjaran + ')' : '') + '\nAlokasi: ' + o.jpMinggu + ' JP per pekan; ' + o.pekan + ' pekan, dengan ' + o.tidakEfektif + ' pekan tidak efektif, sehingga ' + jp + ' JP tersedia' +
      '\n\nTugas:\nSusun daftar materi/tujuan pembelajaran untuk semester ini sebagai SATU tabel dengan kolom persis: | No | Tujuan Pembelajaran / Materi | Alokasi (JP) |. Urut sesuai alur belajar. Sertakan baris "Asesmen Tengah Semester", "Asesmen Akhir Semester", dan "Cadangan / Remedial / Pengayaan". Jumlah Alokasi (JP) harus tepat ' + jp + '. Kolom Alokasi hanya angka. Jangan menulis apa pun selain tabel itu.';
  } else if (o.jenis === 'soal') {
    const lv = o.level === 'Dominan HOTS' ? 'sekitar 60 persen soal HOTS (C4-C6), sisanya MOTS' : o.level === 'Dasar (LOTS)' ? 'dominan LOTS (C1-C2) dengan sedikit MOTS' : 'campuran: kira-kira 30 persen LOTS (C1-C2), 40 persen MOTS (C3), 30 persen HOTS (C4-C6)';
    const opsHuruf = o.opsi === 5 ? 'A, B, C, D, E' : 'A, B, C, D';
    const head = dasar + '\nJenis asesmen: ' + o.jenisAsesmen + '\nKomposisi: ' + o.nPG + ' soal pilihan ganda (' + o.opsi + ' opsi: ' + opsHuruf + ') dan ' + o.nUraian + ' soal uraian\nLevel kognitif: ' + lv;
    tugas = o.bagian === 1
      ? head + '\n\nTugas:\n# Bank Soal: ' + o.topik + '\n## Kisi-kisi\nTabel dengan kolom persis: | No | Tujuan Pembelajaran / Indikator | Level Kognitif | Bentuk | No. Soal |, mencakup SEMUA soal (PG dan uraian, nomor uraian dilanjutkan setelah PG).' + (o.nPG ? '\n## Soal Pilihan Ganda\nBuat tepat ' + o.nPG + ' soal bernomor 1 sampai ' + o.nPG + '. Tiap soal: pertanyaan (sertakan stimulus/konteks pendek untuk soal HOTS), lalu opsi ' + opsHuruf + ' masing-masing di baris sendiri dengan format "A. ...". Pengecoh harus masuk akal dan panjang opsi seimbang; sebar kunci jawaban secara acak.\n## Kunci Jawaban Pilihan Ganda\nTabel | No | Kunci | Level | Pembahasan Singkat |.' : '') + '\nHanya buat bagian di atas; soal uraian dikerjakan pada tahap berikutnya.'
      : head + '\n\nTugas:\n' + (o.nUraian ? '## Soal Uraian\nBuat tepat ' + o.nUraian + ' soal uraian bernomor ' + (o.nPG + 1) + ' sampai ' + (o.nPG + o.nUraian) + ', selaras dengan kisi-kisi. Sertakan stimulus bila perlu.\n## Pedoman Penskoran Uraian\nUntuk tiap soal uraian: jawaban/kunci singkat dan tabel rubrik skor | Kriteria | Skor |, dengan skor maksimum jelas.\n' : '') + '## Pedoman Penilaian\nRumus nilai akhir (jumlah skor PG dan uraian, bobot) dalam daftar singkat.' + (o.nUraian ? '' : ' Tidak ada soal uraian; tulis hanya pedoman penilaian pilihan ganda.');
  }
  return { sys, user: tugas + ctx };
}

// ---------- util HTTP ----------
const jfetch = async (url, opt, ms) => {
  const c = new AbortController(), t = setTimeout(() => c.abort(), ms || 25000);
  try { return await fetch(url, Object.assign({ signal: c.signal }, opt)); } finally { clearTimeout(t); }
};
const FS = (pid, path) => 'https://firestore.googleapis.com/v1/projects/' + encodeURIComponent(pid) + '/databases/(default)/documents/' + path;
const fsStr = f => (f && f.stringValue) || '';

async function verifikasi(token, env) {
  const r = await jfetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + encodeURIComponent(env.FIREBASE_API_KEY), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ idToken: token }) });
  if (!r.ok) throw Object.assign(new Error('Sesi tidak valid. Silakan login ulang.'), { status: 401 });
  const j = await r.json(), u = j.users && j.users[0]; if (!u || !u.localId) throw Object.assign(new Error('Sesi tidak valid. Silakan login ulang.'), { status: 401 });
  return u.localId;
}
async function bacaGuru(uid, token, env) {
  const h = { authorization: 'Bearer ' + token }, pid = env.FIREBASE_PROJECT_ID;
  const s = await jfetch(FS(pid, 'sessions/' + uid), { headers: h });
  if (!s.ok) throw Object.assign(new Error('Sesi aplikasi tidak ditemukan. Silakan login ulang.'), { status: 401 });
  const userId = fsStr(((await s.json()).fields || {}).userId);
  if (!userId) throw Object.assign(new Error('Sesi aplikasi tidak valid.'), { status: 401 });
  const u = await jfetch(FS(pid, 'users/' + encodeURIComponent(userId)), { headers: h });
  if (!u.ok) throw Object.assign(new Error('Akun tidak dapat diverifikasi.'), { status: 403 });
  const f = (await u.json()).fields || {};
  if (!['guru', 'walikelas'].includes(fsStr(f.role)) || fsStr(f.status) !== 'Aktif') throw Object.assign(new Error('Fitur ini khusus akun guru aktif.'), { status: 403 });
  return userId;
}

function tanggalWib() {
  const d = new Date(Date.now() + 7 * 3600 * 1000), p = n => String(n).padStart(2, '0');
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate());
}
async function pakaiKuota(userId, token, env) {
  const h = { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, pid = env.FIREBASE_PROJECT_ID, batas = Math.min(40, int(env.MODUL_LIMIT_HARIAN, 1, 40, 40));
  const url = FS(pid, 'modulKuota/' + userId + '_' + tanggalWib()), g = await jfetch(url, { headers: h });
  let n = 0; if (g.ok) n = parseInt((((await g.json()).fields || {}).n || {}).integerValue, 10) || 0; else if (g.status !== 404) throw Object.assign(new Error('Kuota tidak dapat diperiksa. Pastikan aturan Firestore sudah dipublikasikan.'), { status: 502 });
  if (n >= batas) throw Object.assign(new Error('Batas pembuatan modul hari ini sudah tercapai (' + batas + ' permintaan). Coba lagi besok.'), { status: 429 });
  const p = await jfetch(url, { method: 'PATCH', headers: h, body: JSON.stringify({ fields: { n: { integerValue: String(n + 1) } } }) });
  if (!p.ok) throw Object.assign(new Error('Kuota tidak dapat dicatat. Pastikan aturan Firestore sudah dipublikasikan.'), { status: 502 });
  return { dipakai: n + 1, batas };
}

async function panggilGemini(o, env) {
  const { sys, user } = susunPrompt(o), model = env.GEMINI_MODEL || 'gemini-2.5-flash';
  const gen = { temperature: o.jenis === 'soal' ? 0.6 : 0.7, maxOutputTokens: JENIS[o.jenis].maxTok[o.bagian] };
  if (/2\.5-flash/.test(model)) gen.thinkingConfig = { thinkingBudget: 0 };
  const r = await jfetch('https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
    body: JSON.stringify({ systemInstruction: { parts: [{ text: sys }] }, contents: [{ role: 'user', parts: [{ text: user }] }], generationConfig: gen }),
  }, 55000);
  if (!r.ok) { const t = await r.text().catch(() => ''); throw Object.assign(new Error(r.status === 429 ? 'Layanan AI sedang sibuk atau kuota habis. Coba beberapa saat lagi.' : 'Layanan AI gagal merespons (' + r.status + ').'), { status: 502, detail: t.slice(0, 300) }); }
  const j = await r.json(), c = j.candidates && j.candidates[0], teks = c && c.content && c.content.parts ? c.content.parts.map(p => p.text || '').join('') : '';
  if (!teks.trim()) throw Object.assign(new Error('AI tidak menghasilkan teks (mungkin ditolak oleh filter keamanan). Ubah isian lalu coba lagi.'), { status: 502 });
  return { teks: teks.trim(), terpotong: !!(c && c.finishReason === 'MAX_TOKENS') };
}

async function handler(req, res, env) {
  env = env || process.env;
  const origin = env.ALLOW_ORIGIN || '*';
  res.setHeader('Access-Control-Allow-Origin', origin); res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type'); res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  const kirim = (st, obj) => { res.statusCode = st; res.setHeader('content-type', 'application/json; charset=utf-8'); res.end(JSON.stringify(obj)); };
  if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }
  if (req.method !== 'POST') return kirim(405, { error: 'Metode tidak didukung.' });
  try {
    if (!env.GEMINI_API_KEY || !env.FIREBASE_API_KEY || !env.FIREBASE_PROJECT_ID) throw Object.assign(new Error('Server belum dikonfigurasi (GEMINI_API_KEY, FIREBASE_API_KEY, FIREBASE_PROJECT_ID).'), { status: 500 });
    const m = /^Bearer (.+)$/.exec(req.headers.authorization || ''); if (!m) throw Object.assign(new Error('Anda belum login.'), { status: 401 });
    let body = req.body; if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = null; } }
    if (!body || typeof body !== 'object') throw Object.assign(new Error('Permintaan tidak valid.'), { status: 400 });
    const o = bersihkan(body), uid = await verifikasi(m[1], env), userId = await bacaGuru(uid, m[1], env), kuota = await pakaiKuota(userId, m[1], env), hasil = await panggilGemini(o, env);
    return kirim(200, { teks: hasil.teks, terpotong: hasil.terpotong, kuota });
  } catch (e) {
    if (!e.status) console.error('modul error', e && e.message); else if (e.detail) console.error('modul error', e.message, e.detail);
    return kirim(e.status || 500, { error: e.name === 'AbortError' ? 'Waktu habis saat menghubungi layanan. Coba lagi.' : (e.status ? e.message : 'Terjadi kesalahan pada server.') });
  }
}

module.exports = (req, res) => handler(req, res, process.env);
module.exports.handler = handler;
module.exports.susunPrompt = susunPrompt;
module.exports.bersihkan = bersihkan;
module.exports.config = { maxDuration: 60 };
