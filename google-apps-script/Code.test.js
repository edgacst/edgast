// 실행: node --test google-apps-script/Code.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function fakeSheet(rows) {
  const sheet = {
    rows,
    getLastRow: () => rows.length,
    getLastColumn: () => Math.max(...rows.map((r) => r.length), 0),
    getDataRange: () => sheet.getRange(1, 1, Math.max(rows.length, 1), Math.max(sheet.getLastColumn(), 1)),
    deleteRow: (n) => rows.splice(n - 1, 1),
    // 실제 시트처럼 앞의 '는 텍스트 표시로만 쓰고, =로 시작하면 수식으로 처리한다
    appendRow: (row) => { rows.push([]); sheet.getRange(rows.length, 1, 1, row.length).setValues([row]); },
    setTabColor() {},
    getRange(r, c, h = 1, w = 1) {
      const each = (fn) => Array.from({ length: h }, (_, i) => Array.from({ length: w }, (_, j) => fn(r - 1 + i, c - 1 + j, i, j)));
      const range = {
        getValues: () => each((y, x) => rows[y]?.[x] ?? ''),
        getValue: () => range.getValues()[0][0],
        setValues: (v) => {
          each((y, x, i, j) => {
            const value = v[i][j];
            rows[y] ||= [];
            rows[y][x] = typeof value !== 'string' ? value
              : value[0] === "'" ? value.slice(1)
              : value[0] === '=' ? '#FORMULA' : value;
          });
          return range;
        },
        setValue: (v) => range.setValues([[v]]),
        clearContent: () => { each((y, x) => { if (rows[y]) rows[y][x] = ''; }); while (rows.length && !rows.at(-1).join('')) rows.pop(); },
        setFontWeight: () => range
      };
      return range;
    }
  };
  return sheet;
}

function setup(sheets, props = { ADMIN_TOKEN: 'secret' }, firebaseUser = {}) {
  const trashed = [];
  const item = (id) => ({ setTrashed: () => trashed.push(id) });
  const context = vm.createContext({
    Date,
    SpreadsheetApp: { openById: () => ({
      getSheetByName: (name) => sheets[name] || null,
      insertSheet: (name) => (sheets[name] = fakeSheet([]))
    }) },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (key) => props[key] || null }) },
    ContentService: { MimeType: {}, createTextOutput: (text) => ({ setMimeType: () => JSON.parse(text) }) },
    DriveApp: { getFolderById: item, getFileById: item },
    Utilities: { formatDate: () => '2026-12-17T00:00:00' },
    UrlFetchApp: { fetch: () => ({ getResponseCode: () => 200, getContentText: () => JSON.stringify({ users: [firebaseUser] }) }) }
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'Code.gs'), 'utf8'), context);
  return { trashed, post: (data) => context.doPost({ postData: { contents: JSON.stringify(data) } }) };
}

const d1 = new Date('2026-06-01T10:00:00');
const d2 = new Date('2026-06-02T10:00:00');
const inquiries = () => fakeSheet([
  ['타임스탬프', '이름', '이메일', '연락처', '제목', '내용', '관리자답변'],
  [d1, '가', 'a@x.kr', '01011112222', '제목1', '=IMPORTXML("x")', ''],
  [d2, '나', 'b@x.kr', '01033334444', '제목2', '내용2', '']
]);

test('관리자 비밀번호가 없으면 어떤 값으로도 로그인되지 않는다', () => {
  const { post } = setup({}, {});
  for (const token of ['1324', '', undefined]) assert.equal(post({ action: 'admin-auth', token }).success, false);
  assert.equal(setup({}).post({ action: 'admin-auth', token: 'secret' }).success, true);
});

test('행이 밀린 문의는 삭제·답변하지 않는다', () => {
  const sheet = inquiries();
  const { post } = setup({ Form_Responses: sheet });
  for (const action of ['delete', 'reply']) {
    for (const date of [String(d2), undefined]) {
      assert.equal(post({ action, token: 'secret', row: 2, date, reply: 'x' }).error, 'stale row');
    }
  }
  assert.equal(sheet.rows.length, 3);
  assert.equal(sheet.rows[1][6], '');
  assert.equal(post({ action: 'reply', token: 'secret', row: 3, date: String(d2), reply: '답변' }).success, true);
  assert.equal(sheet.rows[2][6], '답변');
});

test('삭제한 문의는 백업에 한 번만 남고 수식·앞자리 0이 보존된다', () => {
  const sheets = { Form_Responses: inquiries() };
  const { post } = setup(sheets);
  assert.equal(post({ action: 'delete', token: 'secret', row: 2, date: String(d1) }).success, true);
  assert.equal(sheets.Form_Responses.rows.length, 2);
  for (let i = 0; i < 2; i++) post({ action: 'reply', token: 'secret', row: 2, date: String(d2), reply: '답변' + i });
  const backup = sheets['문의백업'].rows;
  assert.deepEqual(backup.map((r) => r[1]), ['이름', '나', '가']);
  assert.equal(backup[1][6], '답변1');
  assert.equal(backup[2][3], '01011112222');
  assert.equal(backup[2][5], '=IMPORTXML("x")');
});

test('업무는 ID가 일치할 때만 삭제하고 첨부도 정리한다', () => {
  const images = JSON.stringify(['https://lh3.googleusercontent.com/d/img1=w1000']);
  const files = JSON.stringify([{ fileId: 'doc1', name: 'a.pdf' }]);
  const sheet = fakeSheet([['ID', '프로젝트명', '이미지', '첨부파일'], ['1718000000000', 'A', images, files], ['1718000000001', 'B', '', '']]);
  const { post, trashed } = setup({ '개발업무': sheet });
  assert.equal(post({ action: 'project-delete', token: 'secret', row: 2, id: 1718000000001 }).error, 'stale row');
  assert.equal(post({ action: 'project-delete', token: 'secret', row: 2 }).error, 'stale row');
  assert.deepEqual(trashed, []);
  assert.equal(post({ action: 'project-delete', token: 'secret', row: 2, id: 1718000000000 }).success, true);
  assert.deepEqual(trashed, ['img1', 'doc1']);
  assert.deepEqual(sheet.rows.map((r) => r[1]), ['프로젝트명', 'B']);
});

test('다운로드 항목을 삭제하면 Drive 파일도 휴지통으로 보낸다', () => {
  const files = [{ fileName: 'a.zip', uploadFolderId: 'folder', chunkFileIds: ['c1'] }, { fileName: 'b.zip', fileId: 'single' }];
  const sheet = fakeSheet([['ID', '첨부파일목록'], ['1', JSON.stringify(files)]]);
  const { post, trashed } = setup({ '다운로드': sheet });
  assert.equal(post({ action: 'download-delete', token: 'secret', id: '1' }).success, true);
  assert.deepEqual(trashed, ['folder', 'single']);
  assert.equal(sheet.rows.length, 1);
});

test('회원 이름은 수식이 아니라 텍스트로 저장된다', () => {
  const sheets = {};
  const { post } = setup(sheets, undefined, { localId: 'u1', email: 'a@x.kr', displayName: '=1+1' });
  assert.equal(post({ action: 'member-sync', idToken: 't' }).success, true);
  assert.equal(sheets['회원'].rows[1][1], '=1+1');
});
