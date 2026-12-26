/* Sheet sync card for the admin campaign Schedule tab: "Sync visit dates from a Google Sheet".
   Team-only. Every request goes to /api/campaign-dash/:id/sheet-sync/* (staff session, same origin).
   Rules this file keeps:
   - Sheet text is shown ONLY with textContent (helper `el`). There is no innerHTML with data in this file; the only
     innerHTML is the fixed icon markup below.
   - The first rows of the sheet stay in this page's memory. Nothing is put in localStorage, sessionStorage, cookies or the address.
   - The browser never sends times. Apply sends the signed preview token and the row keys the person ticked.
   - Phone speed: typing never redraws anything; a group draws 25 rows and adds 25 more on "Show more"; ticking a row
     changes only the Apply button text.
   Loaded by index.html before campaign-ui.js; campaign-ui.js calls sheetSyncUI.mount(). */
const sheetSyncUI = (() => {
  'use strict';
  const PAGE = 25, MAXAPPLY = 50;

  /* ---------- words: English and Korean. Korean is for the korean-language reviewer. ---------- */
  const STR = {
    en: {
      title: 'Sync visit dates from a Google Sheet',
      sub: 'Read visit dates from the brand’s sheet, check them, then apply. The brand is asked to accept every new time.',
      open: 'Open', close: 'Close', lang: 'Language',
      notConnected: 'Not connected', connected: 'Connected · ends …{tail}',
      dis_notsent: 'Send the confirmed creator list to the brand first.',
      dis_none: 'No creator has been accepted by the brand yet.',
      dis_loading: 'Loading the brand list…',
      linkLabel: 'Link of the tab', linkHelp: 'Open the tab in Google Sheets and copy the link from the address bar (it ends with #gid= and a number).',
      linkPlaceholder: 'Paste the Google Sheets link', tabLabel: 'Tab name (for your reference)',
      shareHint: 'The sheet must be set to “Anyone with the link can view”.',
      excelHint: 'Excel file or OneDrive? Open it in Google Sheets first (File, Save as Google Sheets), then paste that link.',
      privacy: 'Anyone with the link can read the whole sheet, not only these columns. If it holds sensitive details such as phone numbers or addresses, share a copy that has only the columns needed.',
      noStore: 'The rows shown here are only for you and are not stored.',
      read: 'Read the tab', reading: 'Reading the sheet…',
      tabRead: 'Tab read: {name} (ends …{tail})', tabReadNoName: 'Tab read (ends …{tail})',
      rowsFound: '{n} rows found. Showing the first {k}.',
      headerRow: 'Header row number', headerRowHelp: 'The row that holds the column names (1 to 10). Click a row number below to choose it.',
      rowsTitle: 'First rows of the tab',
      colsTitle: 'Which column holds…',
      f_name: 'Creator name', f_handle: 'Instagram link or handle', f_date: 'Visit date', f_time: 'Visit time',
      f_end: 'End time (optional, preview only)', f_people: 'Number of people (optional, preview only)',
      combined: 'Date and time are in one column',
      notUsed: 'Not used', typeCol: 'or type a column letter or number', typePlaceholder: 'A or 3',
      badTyped: 'Type a column letter (A to BH) or a number (1 to 60).',
      needCols: 'Choose the date column, and the creator name or the Instagram column.',
      save: 'Save link and columns', saving: 'Saving…', saved: 'Saved.',
      disconnect: 'Disconnect', disconnectAgain: 'Click again to disconnect', disconnected: 'Disconnected. The saved link was deleted.',
      change: 'Change link or columns', savedCols: 'Saved columns', headerRowShort: 'Header row {n}',
      combinedShort: 'date and time in one column',
      preview: 'Preview', previewing: 'Checking the sheet…', previewHelp: 'Nothing changes until you press Apply. A preview is valid for 10 minutes.',
      previewTitle: 'Preview', lastRun: 'Last sync {at}: {n} applied',
      g_new: 'New', g_changed: 'Changed', g_unchanged: 'Unchanged', g_conflict: 'Conflict', g_attention: 'Needs attention', g_skipped: 'Skipped',
      d_new: 'No visit time yet. The sheet adds one.', d_changed: 'The sheet has a different time from the one saved.',
      d_unchanged: 'Same time as saved. Nothing to do.',
      d_conflict: 'The brand already accepted or set this time. Tick a row to replace it and ask the brand again; otherwise it is skipped.',
      d_attention: 'These rows cannot be applied. The reason is shown on each row.', d_skipped: 'Rows with no date yet, cancelled rows and repeats.',
      withWarn: '{n} with a warning',
      cRow: 'Row', cCreator: 'Creator', cSheet: 'In the sheet', cNew: 'New time', cNow: 'Current time', cNote: 'Note', cPick: 'Apply', cPickReplace: 'Replace',
      none: 'None', showMore: 'Show {n} more', empty: 'No rows.', end: 'End', people: 'People',
      w_year: 'Year assumed: the next such date.', w_24: 'Less than 24 hours away.', w_hours: 'Outside the brand’s visit hours.',
      applyN: 'Apply {n} changes', applyOne: 'Apply 1 change', applyNone: 'Nothing to apply',
      applyNote: 'The brand will be asked to accept each new time.', applyCap: 'At most 50 times are applied at once. Run the sync again for the rest.',
      applying: 'Applying…',
      result: 'Result', rCol: 'Result',
      r_applied: 'Applied', r_sheet_changed: 'The sheet changed after the preview, not applied', r_changed_meanwhile: 'Changed meanwhile, not applied',
      r_not_accepted: 'Creator is not brand-accepted, not applied', r_rejected: 'Refused: the time is not allowed', r_failed: 'Failed',
      r_sheet_unreadable: 'The sheet could not be read, not applied',
      undo: 'Undo this sync', undoing: 'Undoing…', undoDone: 'Undo finished.',
      u_undone: 'Restored', u_answered_not_undone: 'The brand already answered, not undone', u_changed_since: 'Changed since, not undone', u_failed: 'Failed',
      appliedSummary: '{n} applied, {m} not applied.',
      e_network: 'Could not reach the server. Check your connection and try again.',
      e_convert: 'Excel and OneDrive files cannot be read directly. Open the file in Google Sheets (File, Save as Google Sheets), then paste the link of that tab.',
      e_bad_link: 'That does not look like a Google Sheets link.', e_not_google: 'Only Google Sheets links are supported.',
      e_no_tab: 'The link has no tab in it. Open the tab you want, then copy the link from the address bar (it ends with #gid= and a number).',
      e_not_shared: 'We could not open that sheet. Set sharing to “Anyone with the link can view”, then try again.',
      e_sheet_missing: 'There is no sheet at that link. Check the link.', e_too_big: 'That tab is too large to read.',
      e_too_many_rows: 'That tab has more than 2000 rows. Nothing was read.', e_too_many_cols: 'That tab has more than 60 columns. Nothing was read.',
      e_empty: 'The tab is empty.', e_header_row: 'The header row is empty or missing. Choose another header row.',
      e_mapping_missing: 'Choose the date column, and the creator name or the Instagram column.',
      e_header_changed: 'A header in the sheet is not where it was saved. Check the column choices and save them again.',
      e_header_duplicate: 'Two columns have the same header. Choose the column by its letter or number.',
      e_duplicate_column: 'The same column is chosen for two fields.',
      e_no_settings: 'Save the link and columns first.', e_no_list: 'Send the confirmed creator list to the brand first.', e_not_sent: 'Send the confirmed creator list to the brand first.',
      e_rate: 'Too many requests. Please wait a minute and try again.', e_origin: 'That request did not come from this site. Reload the page.',
      e_bad_token: 'That preview has expired or is not valid. Preview again.', e_busy: 'A sync is already running for this campaign.',
      e_already: 'This was already done. Preview again.', e_no_secret: 'Sheet sync is not set up on this server yet.', e_no_db: 'The database is not available right now.',
      e_nothing: 'Nothing is selected to apply.', e_over_cap: 'At most 50 times can be applied at once.', e_no_run: 'No such sync, or it is older than 30 days.',
      e_google_down: 'Google did not answer. Try again in a moment.', e_failed: 'Could not complete the sheet sync. Try again.', e_other: 'Something went wrong. Try again.'
    },
    ko: {
      title: '구글 시트에서 방문 일정 가져오기',
      sub: '브랜드 시트의 방문 일정을 읽어 확인한 뒤 적용합니다. 새 일정은 브랜드에 수락을 요청합니다.',
      open: '열기', close: '닫기', lang: '언어',
      notConnected: '연결 안 됨', connected: '연결됨 · ID …{tail}',
      dis_notsent: '확정된 크리에이터 목록을 먼저 브랜드에 보내 주세요.',
      dis_none: '브랜드가 수락한 크리에이터가 아직 없습니다.',
      dis_loading: '브랜드 목록을 불러오는 중…',
      linkLabel: '탭 링크', linkHelp: '구글 시트에서 가져올 탭을 열고 주소창의 링크를 복사해 붙여넣으세요. 링크 끝에 #gid=숫자가 있어야 합니다.',
      linkPlaceholder: '구글 시트 링크를 붙여넣기', tabLabel: '탭 이름(참고용)',
      shareHint: '시트 공유 설정이 “링크가 있는 모든 사용자 - 뷰어”여야 합니다.',
      excelHint: '엑셀 파일이나 OneDrive 파일은 먼저 구글 시트로 변환(파일 > Google Sheets로 저장)한 뒤 그 링크를 붙여넣으세요.',
      privacy: '링크가 있는 사람은 이 열뿐 아니라 시트 전체를 볼 수 있습니다. 전화번호나 주소 같은 민감한 정보가 있으면 필요한 열만 남긴 사본을 공유하세요.',
      noStore: '여기에 보이는 행은 본인에게만 보이며 저장되지 않습니다.',
      read: '탭 읽기', reading: '시트를 읽는 중…',
      tabRead: '읽은 탭: {name} (ID …{tail})', tabReadNoName: '탭을 읽었습니다 (ID …{tail})',
      rowsFound: '{n}행을 찾았습니다. 처음 {k}행을 보여 드립니다.',
      headerRow: '제목 행 번호', headerRowHelp: '열 이름이 있는 행(1~10)입니다. 아래 행 번호를 눌러 지정할 수도 있습니다.',
      rowsTitle: '탭의 처음 몇 행',
      colsTitle: '각 항목이 있는 열을 선택하세요',
      f_name: '크리에이터 이름', f_handle: '인스타그램 링크 또는 아이디', f_date: '방문 날짜', f_time: '방문 시간',
      f_end: '종료 시간(선택, 미리보기용)', f_people: '인원(선택, 미리보기용)',
      combined: '날짜와 시간이 한 열에 있음',
      notUsed: '사용 안 함', typeCol: '또는 열 문자나 번호를 직접 입력', typePlaceholder: 'A 또는 3',
      badTyped: '열 문자(A~BH) 또는 번호(1~60)를 입력하세요.',
      needCols: '날짜 열과, 이름 또는 인스타그램 열을 선택하세요.',
      save: '저장', saving: '저장 중…', saved: '저장했습니다.',
      disconnect: '연결 해제', disconnectAgain: '한 번 더 누르면 연결이 해제됩니다', disconnected: '연결을 해제했고 저장된 링크를 삭제했습니다.',
      change: '링크나 열 변경', savedCols: '저장된 열', headerRowShort: '제목 행 {n}',
      combinedShort: '날짜와 시간이 한 열',
      preview: '미리보기', previewing: '시트를 확인하는 중…', previewHelp: '적용을 누르기 전에는 아무것도 바뀌지 않습니다. 미리보기는 10분간 유효합니다.',
      previewTitle: '미리보기', lastRun: '마지막 가져오기 {at}: {n}건 적용',
      g_new: '신규', g_changed: '변경', g_unchanged: '변경 없음', g_conflict: '충돌', g_attention: '확인 필요', g_skipped: '건너뜀',
      d_new: '아직 방문 일정이 없는 크리에이터입니다. 적용하면 시트의 일정이 추가됩니다.', d_changed: '저장된 일정과 시트의 일정이 다릅니다.',
      d_unchanged: '저장된 일정과 같습니다. 할 일이 없습니다.',
      d_conflict: '브랜드가 이미 수락했거나 정한 일정입니다. 행을 선택하면 시트의 일정으로 바꾸고 브랜드에 다시 수락을 요청합니다. 선택하지 않으면 건너뜁니다.',
      d_attention: '이 행은 적용할 수 없습니다. 이유는 각 행에 표시됩니다.', d_skipped: '날짜가 아직 없는 행, 취소된 행, 중복 행입니다.',
      withWarn: '경고 {n}건',
      cRow: '행', cCreator: '크리에이터', cSheet: '시트 내용', cNew: '새 일정', cNow: '저장된 일정', cNote: '비고', cPick: '적용', cPickReplace: '바꾸기',
      none: '없음', showMore: '{n}행 더 보기', empty: '행이 없습니다.', end: '종료', people: '인원',
      w_year: '연도가 없어 가장 가까운 해로 가정했습니다.', w_24: '24시간 이내의 일정입니다.', w_hours: '브랜드가 정한 방문 가능 시간이나 휴게시간을 벗어나거나 겹칩니다.',
      applyN: '{n}건 적용', applyOne: '1건 적용', applyNone: '적용할 내용 없음',
      applyNote: '새 일정은 브랜드에 수락을 요청합니다.', applyCap: '한 번에 최대 50건까지 적용됩니다. 나머지는 다시 가져오기를 실행하세요.',
      applying: '적용 중…',
      result: '결과', rCol: '결과',
      r_applied: '적용됨', r_sheet_changed: '미리보기 이후 시트가 바뀌어 적용하지 않았습니다', r_changed_meanwhile: '미리보기 뒤에 일정이 바뀌어 적용하지 않았습니다',
      r_not_accepted: '브랜드가 수락하지 않은 크리에이터여서 적용하지 않았습니다', r_rejected: '허용되지 않는 일정이어서 거부되었습니다', r_failed: '실패',
      r_sheet_unreadable: '시트를 읽을 수 없어 적용하지 않았습니다',
      undo: '이번 가져오기 되돌리기', undoing: '되돌리는 중…', undoDone: '되돌리기가 끝났습니다.',
      u_undone: '원래대로 되돌림', u_answered_not_undone: '브랜드가 이미 응답해 되돌리지 않았습니다', u_changed_since: '이후 변경되어 되돌리지 않았습니다', u_failed: '실패',
      appliedSummary: '{n}건 적용, {m}건 미적용.',
      e_network: '서버에 연결할 수 없습니다. 연결 상태를 확인하고 다시 시도해 주세요.',
      e_convert: '엑셀과 OneDrive 파일은 바로 읽을 수 없습니다. 파일을 구글 시트로 변환(파일 > Google Sheets로 저장)한 뒤 그 탭의 링크를 붙여넣으세요.',
      e_bad_link: '구글 시트 링크가 아닌 것 같습니다. 구글 시트 주소를 다시 붙여넣어 주세요.', e_not_google: '구글 시트 링크만 사용할 수 있습니다. 엑셀이나 OneDrive 파일이면 구글 시트로 변환해 주세요.',
      e_no_tab: '링크에 탭 정보가 없습니다. 원하는 탭을 열고 주소창의 링크를 복사하세요(끝에 #gid=숫자가 있어야 함).',
      e_not_shared: '이 시트는 링크로 공유되어 있지 않아 읽을 수 없습니다. 공유를 “링크가 있는 모든 사용자 - 뷰어”로 바꾼 뒤 다시 시도해 주세요.',
      e_sheet_missing: '이 링크에 시트가 없습니다. 링크를 확인하세요.', e_too_big: '탭이 너무 커서 읽을 수 없습니다. 행을 줄인 탭을 사용해 주세요.',
      e_too_many_rows: '탭이 2,000행을 넘어 읽지 않았습니다. 행을 줄인 탭을 사용해 주세요.', e_too_many_cols: '탭이 60열을 넘어 읽지 않았습니다. 열을 줄인 탭을 사용해 주세요.',
      e_empty: '탭이 비어 있습니다.', e_header_row: '제목 행이 비어 있거나 없습니다. 다른 제목 행을 선택하세요.',
      e_mapping_missing: '날짜 열과, 이름 또는 인스타그램 열을 선택하세요.',
      e_header_changed: '저장된 위치에 제목이 없습니다. 열 선택을 확인하고 다시 저장하세요.',
      e_header_duplicate: '제목이 같은 열이 둘 이상 있습니다. 열 문자나 번호로 선택하세요.',
      e_duplicate_column: '같은 열이 두 항목에 선택되었습니다.',
      e_no_settings: '먼저 링크와 열을 저장하세요.', e_no_list: '확정된 크리에이터 목록을 먼저 브랜드에 보내 주세요.', e_not_sent: '확정된 크리에이터 목록을 먼저 브랜드에 보내 주세요.',
      e_rate: '요청이 너무 많습니다. 1분 뒤에 다시 시도해 주세요.', e_origin: '페이지가 오래되었습니다. 새로고침한 뒤 다시 시도해 주세요.',
      e_bad_token: '미리보기 시간이 지났습니다. 미리보기를 다시 눌러 주세요.', e_busy: '이 캠페인에서 가져오기가 이미 실행 중입니다. 잠시 후 다시 시도해 주세요.',
      e_already: '이미 처리된 요청입니다. 다시 미리보기를 하세요.', e_no_secret: '이 서버에 시트 가져오기가 아직 설정되지 않았습니다.', e_no_db: '지금은 저장할 수 없습니다. 잠시 후 다시 시도해 주세요.',
      e_nothing: '적용할 항목이 선택되지 않았습니다.', e_over_cap: '한 번에 최대 50건까지 적용할 수 있습니다.', e_no_run: '해당 가져오기가 없거나 30일이 지났습니다.',
      e_google_down: '구글에서 응답이 없습니다. 잠시 후 다시 시도해 주세요.', e_failed: '시트 가져오기를 완료하지 못했습니다. 다시 시도해 주세요.', e_other: '문제가 생겼습니다. 다시 시도해 주세요.'
    }
  };
  /* server codes that the page words itself (the server text is English only) */
  const ERRKEY = { 'bad-link': 'e_bad_link', 'not-google': 'e_not_google', convert: 'e_convert', 'no-tab': 'e_no_tab', 'not-shared': 'e_not_shared', 'sheet-missing': 'e_sheet_missing',
    'too-big': 'e_too_big', 'too-many-rows': 'e_too_many_rows', 'too-many-cols': 'e_too_many_cols', empty: 'e_empty', 'header-row': 'e_header_row', 'mapping-missing': 'e_mapping_missing',
    'header-changed': 'e_header_changed', 'header-duplicate': 'e_header_duplicate', 'duplicate-column': 'e_duplicate_column', 'no-settings': 'e_no_settings', 'no-list': 'e_no_list',
    'not-sent': 'e_not_sent', rate: 'e_rate', origin: 'e_origin', 'bad-token': 'e_bad_token', busy: 'e_busy', already: 'e_already', 'no-secret': 'e_no_secret', 'no-db': 'e_no_db',
    nothing: 'e_nothing', 'over-cap': 'e_over_cap', 'no-run': 'e_no_run', 'google-down': 'e_google_down', failed: 'e_failed', 'bad-response': 'e_google_down' };
  /* row reasons from the server (preview) in both languages; unknown codes fall back to the server's English text */
  const WHY = {
    en: { blank: 'No date', tbd: 'No date yet', cancel: 'Marked as cancelled in the sheet (not applied)', bad: 'Could not read the date or time', ambiguous: 'Could be day or month, or am or pm: write it in full',
      weekday: 'The weekday does not match the date', multiple: 'More than one date in the cell', serial: 'A raw number, not a date', 'range-order': 'The end time is before the start',
      'no-time': 'Date but no time. Add a time in the sheet.', past: 'That time has already passed', 'too-far': 'More than a year ahead', 'not-accepted': 'This creator is not brand-accepted',
      'not-listed': 'Not on this campaign’s creator list', ambiguous_match: 'More than one creator matches', 'no-creator': 'No creator name or Instagram in the row',
      'assign-invalid': 'That creator is not brand-accepted on this campaign', 'duplicate-different': 'The same creator appears in several rows with different times',
      'duplicate-same': 'Same creator and time as an earlier row', 'assigned-skip': 'Skipped by staff', 'no-date': 'No date yet', 'over-cap': 'Over the limit of 50 per run. Run the sync again after applying.',
      accepted: 'The brand already accepted this time.', 'brand-set': 'The brand set this time.', 'open-change': 'The brand asked for a change to this time.' },
    ko: { blank: '날짜 없음', tbd: '날짜가 아직 없음', cancel: '시트에 취소로 표시됨(적용하지 않음)', bad: '날짜나 시간을 읽을 수 없음', ambiguous: '일/월 또는 오전/오후가 불분명합니다. 자세히 적어 주세요',
      weekday: '요일이 날짜와 맞지 않음', multiple: '한 칸에 날짜가 여러 개 있음', serial: '날짜가 아닌 숫자임', 'range-order': '종료 시간이 시작보다 앞섰',
      'no-time': '날짜는 있지만 시간이 없음. 시트에 시간을 추가하세요.', past: '이미 지난 시간임', 'too-far': '1년을 넘는 먼 날짜임', 'not-accepted': '브랜드가 수락하지 않은 크리에이터임',
      'not-listed': '이 캠페인의 크리에이터 목록에 없음', ambiguous_match: '일치하는 크리에이터가 여럿임', 'no-creator': '행에 크리에이터 이름이나 인스타그램이 없음',
      'assign-invalid': '이 캠페인에서 브랜드가 수락하지 않은 크리에이터임', 'duplicate-different': '같은 크리에이터가 여러 행에 서로 다른 시간으로 있음',
      'duplicate-same': '앞의 행과 같은 크리에이터, 같은 시간', 'assigned-skip': '담당자가 건너뜀', 'no-date': '날짜가 아직 없음', 'over-cap': '한 번에 50건 한도를 넘었습니다. 적용 후 다시 가져오기를 실행하세요.',
      accepted: '브랜드가 이미 수락한 일정입니다.', 'brand-set': '브랜드가 정한 일정입니다.', 'open-change': '브랜드가 이 일정의 변경을 요청했습니다.' }
  };
  const FIELDS = ['name', 'handle', 'date', 'time', 'end', 'people'];
  const GUESS = { name: /^(name|creator(\s*name)?|full\s*name|이름|성함|크리에이터)$/i, handle: /(instagram|insta|\big\b|handle|인스타|아이디|계정)/i,
    date: /(visit\s*date|^date$|방문\s*(일|날짜)|날짜|일자|예약일)/i, time: /(visit\s*time|^time$|방문\s*시간|시간|예약\s*시간)/i,
    end: /(end|종료|마감)/i, people: /(people|guests?|인원|동반)/i };

  /* ---------- tiny DOM helpers: text only ---------- */
  const NS = 'http://www.w3.org/2000/svg';
  function el(tag, cls, text, attrs) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    if (attrs) for (const k of Object.keys(attrs)) n.setAttribute(k, attrs[k]);
    return n;
  }
  const ICONS = { sheet: '<rect x="4" y="3" width="16" height="18" rx="3"/><path d="M4 9h16M4 15h16M10 3v18"/>', check: '<path d="m5 12 5 5 9-10"/>', alert: '<path d="M12 4 3 20h18z"/><path d="M12 10v4M12 17v.5"/>',
    plus: '<path d="M12 5v14M5 12h14"/>', swap: '<path d="M7 7h11l-3-3M17 17H6l3 3"/>', minus: '<path d="M5 12h14"/>', lock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>', skip: '<path d="M5 5l9 7-9 7zM18 5v14"/>' };
  function icon(name, cls) {
    const s = document.createElementNS(NS, 'svg');
    s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('fill', 'none'); s.setAttribute('stroke', 'currentColor'); s.setAttribute('stroke-width', '1.5');
    s.setAttribute('stroke-linecap', 'round'); s.setAttribute('stroke-linejoin', 'round'); s.setAttribute('aria-hidden', 'true');
    s.innerHTML = ICONS[name] || ''; /* fixed markup from the table above, never data */
    const w = el('span', cls || 'ci'); w.setAttribute('aria-hidden', 'true'); w.appendChild(s); return w;
  }
  const letter = (i) => (i >= 26 ? String.fromCharCode(64 + Math.floor(i / 26)) : '') + String.fromCharCode(65 + (i % 26));
  function parseCol(text) {
    const t = String(text || '').trim();
    if (/^\d{1,2}$/.test(t)) { const n = +t; return n >= 1 && n <= 60 ? n - 1 : -1; }
    if (/^[A-Za-z]{1,2}$/.test(t)) { const u = t.toUpperCase(); const n = u.length === 1 ? u.charCodeAt(0) - 65 : (u.charCodeAt(0) - 64) * 26 + u.charCodeAt(1) - 65; return n >= 0 && n < 60 ? n : -1; }
    return -1;
  }
  const slotText = (s) => String(s || '').replace('T', ' ');

  /* ---------- one instance per campaign; its root element lives on while the Schedule tab redraws around it ---------- */
  const instances = new Map();
  function create(cpId) {
    const st = {
      lang: /^ko/i.test(document.documentElement.lang || '') ? 'ko' : 'en', openCard: false, ready: false, why: 'dis_loading', onChange: null,
      settings: null, loadedSettings: false, editing: false, link: '', tabName: '', head: null, headerRow: 1, combined: false, map: {}, busy: '', msg: null, disconnectArmed: false,
      prev: null, picks: null, shown: {}, collapsed: { unchanged: true, skipped: true }, result: null, undo: null, runId: ''
    };
    FIELDS.forEach((f) => { st.map[f] = { sel: '', typed: '' }; });
    const t = (k, v) => { let s = (STR[st.lang] && STR[st.lang][k]) || STR.en[k] || k; if (v) for (const x of Object.keys(v)) s = s.split('{' + x + '}').join(String(v[x])); return s; };
    const base = '/api/campaign-dash/' + encodeURIComponent(cpId) + '/sheet-sync';
    const root = el('section', 'card ss-card'); root.setAttribute('aria-label', STR.en.title);
    const headBox = el('div', 'ss-head'), body = el('div', 'ss-body'), live = el('p', 'ss-live'); live.setAttribute('role', 'status'); live.setAttribute('aria-live', 'polite');
    root.append(headBox, live, body);

    async function call(method, path, payload) {
      let res, data = null;
      try { res = await fetch(base + path, { method, headers: payload === undefined ? {} : { 'Content-Type': 'application/json' }, body: payload === undefined ? undefined : JSON.stringify(payload), cache: 'no-store' }); }
      catch (e) { return { ok: false, code: 'network' }; }
      try { data = await res.json(); } catch (e) { data = null; }
      if (!res.ok || !data || data.ok === false) return { ok: false, code: (data && data.code) || (res.status === 429 ? 'rate' : 'other'), error: data && data.error, status: res.status };
      return data;
    }
    const errText = (r) => {
      if (r.code === 'network') return t('e_network');
      const k = ERRKEY[r.code];
      return k ? t(k) : t('e_other');
    };
    const say = (kind, text) => { st.msg = text ? { kind, text } : null; live.textContent = text || ''; live.className = 'ss-live' + (text ? ' ss-' + kind : ''); };
    const setBusy = (what) => { st.busy = what; root.setAttribute('aria-busy', what ? 'true' : 'false'); root.querySelectorAll('button[data-busy-off]').forEach((b) => { b.disabled = !!what; }); };

    /* ----- header ----- */
    function drawHead() {
      headBox.replaceChildren();
      const left = el('div', 'ss-title');
      left.append(icon('sheet'));
      const tx = el('div'); tx.append(el('h3', '', t('title')), el('p', 'card-sub', t('sub')));
      left.append(tx);
      const right = el('div', 'ss-head-tools');
      const s = st.settings;
      right.append(el('span', 'pill ' + (s && s.connected ? 'green' : 'grey'), s && s.connected ? t('connected', { tail: s.tail }) : t('notConnected')));
      const seg = el('div', 'cv-segments ss-lang'); seg.setAttribute('role', 'group'); seg.setAttribute('aria-label', t('lang'));
      [['en', 'EN'], ['ko', '한국어']].forEach(([v, l]) => { const b = el('button', st.lang === v ? 'active' : '', l, { type: 'button', 'aria-pressed': st.lang === v ? 'true' : 'false' }); b.addEventListener('click', () => { st.lang = v; drawAll(); }); seg.append(b); });
      right.append(seg);
      const tog = el('button', 'btn sm ss-toggle', st.openCard ? t('close') : t('open'), { type: 'button', 'aria-expanded': st.openCard ? 'true' : 'false' });
      tog.addEventListener('click', () => { st.openCard = !st.openCard; if (st.openCard && !st.loadedSettings) loadSettings(); drawHead(); drawBody(); });
      right.append(tog);
      headBox.append(left, right);
    }

    /* ----- settings ----- */
    async function loadSettings() {
      st.loadedSettings = true;
      const r = await call('GET', '/settings');
      if (r.ok) { st.settings = r.settings; if (r.settings.connected) { st.tabName = r.settings.tabName || ''; } }
      else say('err', errText(r));
      drawHead(); drawBody();
    }

    /* ----- body ----- */
    function drawBody() {
      body.replaceChildren();
      body.hidden = !st.openCard; if (!st.openCard) return;
      if (!st.ready) { const n = el('p', 'ss-disabled'); n.append(icon('lock', 'ss-mini'), el('span', '', t(st.why))); body.append(n); return; }
      const s = st.settings;
      if (s && s.connected && !st.editing) { drawConnected(s); }
      else drawSetup();
      if (st.prev) drawPreview();
      if (st.result) drawResult();
    }

    function notes() {
      const w = el('div', 'ss-notes');
      w.append(el('p', '', t('shareHint')), el('p', '', t('excelHint')));
      const p = el('p', 'ss-privacy'); p.append(icon('alert', 'ss-mini'), el('span', '', t('privacy'))); w.append(p);
      return w;
    }

    function drawSetup() {
      const f = el('div', 'ss-setup');
      f.append(el('h4', 'ss-h', t('linkLabel')));
      const row = el('div', 'ss-linkrow');
      const li = el('input', 'ss-input', '', { type: 'text', id: 'ssLink-' + cpId, maxlength: '400', autocomplete: 'off', spellcheck: 'false', placeholder: t('linkPlaceholder'), 'aria-describedby': 'ssLinkHelp-' + cpId });
      li.value = st.link; li.addEventListener('input', () => { st.link = li.value; });
      const ti = el('input', 'ss-input ss-tab', '', { type: 'text', maxlength: '60', autocomplete: 'off', 'aria-label': t('tabLabel'), placeholder: t('tabLabel') });
      ti.value = st.tabName; ti.addEventListener('input', () => { st.tabName = ti.value; });
      const rb = el('button', 'btn primary sm', t('read'), { type: 'button', 'data-busy-off': '1' });
      rb.addEventListener('click', () => readTab());
      row.append(li, ti, rb);
      f.append(row, el('p', 'ss-help', t('linkHelp'), { id: 'ssLinkHelp-' + cpId }), notes());
      if (st.head) f.append(drawMapping());
      body.append(f);
    }

    async function readTab() {
      if (st.busy) return;
      say('', ''); setBusy('read'); say('info', t('reading'));
      const useSaved = !st.link.trim() && st.settings && st.settings.connected;
      const r = await call('POST', '/header-rows', useSaved ? {} : { link: st.link.trim() });
      setBusy('');
      if (!r.ok) { say('err', errText(r)); return; }
      say('ok', '');
      st.head = r; st.preview = null; st.result = null;
      guessAll(); applySavedMapping();
      drawBody();
      const h = body.querySelector('.ss-cols-title'); if (h) h.focus();
    }

    const headerCells = () => (st.head && st.head.rows[st.headerRow - 1]) || [];
    function guessAll() {
      const hc = headerCells(), used = new Set();
      FIELDS.forEach((f) => { st.map[f] = { sel: '', typed: '' }; });
      FIELDS.forEach((f) => { const i = hc.findIndex((x, k) => x && !used.has(k) && GUESS[f].test(x)); if (i >= 0) { st.map[f].sel = String(i); used.add(i); } });
    }
    /* when a mapping is saved, show its columns as chosen (only if the same header row is shown) */
    function applySavedMapping() {
      const s = st.settings; if (!s || !s.connected || !s.mapping || st.link.trim()) return;
      const m = s.mapping; st.headerRow = m.headerRow || 1; st.combined = !!m.combined;
      const hc = headerCells(), used = new Set(), maps = {};
      FIELDS.forEach((f) => {
        const spec = m[f]; maps[f] = { sel: '', typed: '' }; if (!spec) return;
        let idx = spec.index;
        if (spec.header !== undefined) { const lo = String(spec.header).toLowerCase(); if (!(idx !== undefined && String(hc[idx] || '').toLowerCase() === lo)) { const hit = hc.findIndex((x) => String(x).toLowerCase() === lo); if (hit >= 0) idx = hit; } }
        if (idx !== undefined && idx < hc.length) { maps[f].sel = String(idx); used.add(idx); } else if (idx !== undefined) maps[f].typed = String(idx + 1);
      });
      st.map = maps;
    }

    function drawMapping() {
      const w = el('div', 'ss-map');
      const h = el('h4', 'ss-h ss-cols-title', t('colsTitle'), { tabindex: '-1' });
      const meta = el('p', 'ss-meta'); const nm = st.tabName.trim();
      meta.textContent = (nm ? t('tabRead', { name: nm, tail: st.head.tail }) : t('tabReadNoName', { tail: st.head.tail })) + ' · ' + t('rowsFound', { n: st.head.total, k: st.head.shown });
      w.append(el('h4', 'ss-h', t('rowsTitle')), meta, rowsTable(), el('p', 'ss-help', t('noStore')));
      const hr = el('label', 'ss-field ss-hr'); hr.append(el('span', '', t('headerRow')));
      const hi = el('input', 'ss-input ss-num', '', { type: 'number', min: '1', max: '10', step: '1', value: String(st.headerRow), 'aria-describedby': 'ssHrHelp-' + cpId });
      hi.addEventListener('change', () => { setHeaderRow(+hi.value); });
      hr.append(hi); w.append(hr, el('p', 'ss-help', t('headerRowHelp'), { id: 'ssHrHelp-' + cpId }));
      w.append(h);
      const grid = el('div', 'ss-grid');
      FIELDS.forEach((f) => {
        const box = el('div', 'ss-field'); box.dataset.field = f;
        if (f === 'time') box.classList.toggle('ss-off', st.combined);
        const id = 'ssF-' + cpId + '-' + f;
        box.append(el('label', 'ss-lab', t('f_' + f), { for: id }));
        const sel = el('select', 'ss-input', '', { id });
        sel.append(new Option(t('notUsed'), ''));
        headerCells().forEach((x, i) => { sel.append(new Option(letter(i) + ' · ' + (x || '—'), String(i))); });
        sel.value = st.map[f].sel; if (sel.value !== st.map[f].sel) sel.value = '';
        sel.addEventListener('change', () => { st.map[f].sel = sel.value; if (sel.value) { st.map[f].typed = ''; ty.value = ''; } });
        const ty = el('input', 'ss-input ss-type', '', { type: 'text', maxlength: '3', autocomplete: 'off', placeholder: t('typePlaceholder'), 'aria-label': t('f_' + f) + ': ' + t('typeCol') });
        ty.value = st.map[f].typed; ty.addEventListener('input', () => { st.map[f].typed = ty.value; });
        box.append(sel, el('span', 'ss-or', t('typeCol')), ty);
        grid.append(box);
      });
      w.append(grid);
      const cb = el('label', 'ss-check'); const ci = el('input', '', '', { type: 'checkbox' }); ci.checked = st.combined;
      ci.addEventListener('change', () => { st.combined = ci.checked; const tb = grid.querySelector('[data-field="time"]'); if (tb) tb.classList.toggle('ss-off', st.combined); });
      cb.append(ci, el('span', '', t('combined')));
      const act = el('div', 'ss-actions');
      const sv = el('button', 'btn primary sm', t('save'), { type: 'button', 'data-busy-off': '1' }); sv.addEventListener('click', () => saveSettings());
      act.append(sv);
      if (st.settings && st.settings.connected) { const cn = el('button', 'btn sm', t('close'), { type: 'button' }); cn.addEventListener('click', () => { st.editing = false; st.link = ''; drawBody(); }); act.append(cn); }
      w.append(cb, act);
      return w;
    }

    function rowsTable() {
      const wrap = el('div', 'ss-scroll'); wrap.setAttribute('role', 'region'); wrap.setAttribute('tabindex', '0'); wrap.setAttribute('aria-label', t('rowsTitle'));
      const tb = el('table', 'ss-sample'); const cols = Math.min(st.head.columns, 12);
      const th = el('thead'), hr = el('tr'); hr.append(el('th', '', '#', { scope: 'col' }));
      for (let i = 0; i < cols; i++) hr.append(el('th', '', letter(i), { scope: 'col' }));
      th.append(hr); const bd = el('tbody');
      st.head.rows.forEach((r, ri) => {
        const tr = el('tr', ri + 1 === st.headerRow ? 'ss-is-head' : '');
        const rn = el('th', '', '', { scope: 'row' }); const b = el('button', 'ss-rn', String(ri + 1), { type: 'button', 'aria-label': t('headerRow') + ' ' + (ri + 1), 'aria-pressed': ri + 1 === st.headerRow ? 'true' : 'false' });
        b.addEventListener('click', () => setHeaderRow(ri + 1)); rn.append(b); tr.append(rn);
        for (let i = 0; i < cols; i++) tr.append(el('td', '', r[i] || ''));
        bd.append(tr);
      });
      tb.append(th, bd); wrap.append(tb); return wrap;
    }
    function setHeaderRow(n) {
      if (!Number.isInteger(n) || n < 1 || n > 10) n = 1;
      st.headerRow = n; guessAll(); drawBody();
    }

    function specFor(f) {
      const m = st.map[f], hc = headerCells();
      let idx = -1;
      if (m.typed.trim()) { idx = parseCol(m.typed); if (idx < 0) return { bad: true }; }
      else if (m.sel !== '') idx = +m.sel; else return null;
      const name = String(hc[idx] || ''), dup = hc.filter((x) => String(x).toLowerCase() === name.toLowerCase()).length > 1;
      return name && name.length < 60 && !dup ? { header: name, index: idx } : { index: idx };
    }
    async function saveSettings() {
      if (st.busy) return;
      const mapping = { headerRow: st.headerRow, combined: st.combined };
      for (const f of FIELDS) {
        if (f === 'time' && st.combined) continue;
        const sp = specFor(f); if (sp && sp.bad) { say('err', t('badTyped')); return; } if (sp) mapping[f] = sp;
      }
      if (!mapping.date || (!mapping.name && !mapping.handle)) { say('err', t('needCols')); return; }
      const payload = { mapping, tabName: st.tabName.trim() };
      if (st.link.trim()) payload.link = st.link.trim();
      setBusy('save'); say('info', t('saving'));
      const r = await call('PUT', '/settings', payload);
      setBusy('');
      if (!r.ok) { say('err', errText(r)); return; }
      st.settings = r.settings; st.editing = false; st.link = ''; st.prev = null; st.result = null; st.disconnectArmed = false;
      say('ok', t('saved')); drawHead(); drawBody();
    }

    function drawConnected(s) {
      const c = el('div', 'ss-conn');
      const sum = el('div', 'ss-sum');
      sum.append(el('p', 'ss-meta', (s.tabName ? s.tabName + ' · ' : '') + t('connected', { tail: s.tail })));
      const bits = [t('headerRowShort', { n: s.headerRow || (s.mapping && s.mapping.headerRow) || 1 })];
      const m = s.mapping || {};
      FIELDS.forEach((f) => { if (f === 'time' && m.combined) { bits.push(t('f_date') + ' + ' + t('f_time') + ': ' + t('combinedShort')); return; } const sp = m[f]; if (sp) bits.push(t('f_' + f).replace(/\s*\(.*\)$/, '') + ': ' + (sp.header ? sp.header : letter(sp.index))); });
      const ul = el('ul', 'ss-cols'); bits.forEach((b) => ul.append(el('li', '', b)));
      sum.append(el('h4', 'ss-h', t('savedCols')), ul);
      if (s.lastRun) sum.append(el('p', 'ss-help', t('lastRun', { at: String(s.lastRun.at || '').slice(0, 16).replace('T', ' '), n: (s.lastRun.counts && s.lastRun.counts.applied) || 0 })));
      const act = el('div', 'ss-actions');
      const pv = el('button', 'btn primary sm', t('preview'), { type: 'button', 'data-busy-off': '1' }); pv.addEventListener('click', () => runPreview());
      const ch = el('button', 'btn sm', t('change'), { type: 'button', 'data-busy-off': '1' }); ch.addEventListener('click', () => { st.editing = true; st.link = ''; st.head = null; drawBody(); readTab(); });
      const dc = el('button', 'btn sm ss-danger', st.disconnectArmed ? t('disconnectAgain') : t('disconnect'), { type: 'button', 'data-busy-off': '1' });
      dc.addEventListener('click', async () => {
        if (!st.disconnectArmed) { st.disconnectArmed = true; dc.textContent = t('disconnectAgain'); return; }
        setBusy('del'); const r = await call('DELETE', '/settings'); setBusy('');
        if (!r.ok) { say('err', errText(r)); return; }
        st.settings = r.settings; st.head = null; st.prev = null; st.result = null; st.disconnectArmed = false; st.link = ''; st.tabName = ''; say('ok', t('disconnected')); drawHead(); drawBody();
      });
      act.append(pv, ch, dc);
      const lastId = (s.lastRun && s.lastRun.runId) || '';
      if (lastId && !st.result) { const ub = el('button', 'btn sm', t('undo'), { type: 'button', 'data-busy-off': '1' }); ub.addEventListener('click', () => runUndo(lastId)); act.append(ub); }
      c.append(sum, act, el('p', 'ss-help', t('previewHelp')), notes());
      body.append(c);
    }

    /* ----- preview ----- */
    async function runPreview() {
      if (st.busy) return;
      st.result = null; setBusy('prev'); say('info', t('previewing'));
      const r = await call('POST', '/preview', {});
      setBusy('');
      if (!r.ok) { st.prev = null; say('err', errText(r)); drawBody(); return; }
      say('ok', '');
      st.prev = r; st.shown = {}; st.collapsed = { unchanged: true, skipped: true };
      st.picks = new Set(r.rows.filter((x) => x.status === 'new' || x.status === 'changed').map((x) => x.key));
      drawBody();
      const h = body.querySelector('.ss-prev-title'); if (h) h.focus();
    }
    const groupOf = (r) => r.status === 'error' || r.status === 'deferred' || (r.status === 'skipped' && r.code === 'no-time') ? 'attention' : r.status;
    const ORDER = [['new', 'plus'], ['changed', 'swap'], ['unchanged', 'check'], ['conflict', 'alert'], ['attention', 'alert'], ['skipped', 'skip']];
    const why = (r) => { const w = WHY[st.lang] || WHY.en; if (r.code && w[r.code]) return w[r.code]; if (r.code === 'no-date') return w['no-date']; if (r.status === 'conflict') return w[r.conflict] || ''; return r.message || ''; };

    function drawPreview() {
      const p = st.prev, box = el('div', 'ss-prev');
      box.append(el('h4', 'ss-h ss-prev-title', t('previewTitle'), { tabindex: '-1' }));
      const groups = {}; ORDER.forEach(([g]) => { groups[g] = []; }); p.rows.forEach((r) => groups[groupOf(r)].push(r));
      const chips = el('div', 'ss-chips');
      ORDER.forEach(([g]) => { if (groups[g].length) chips.append(el('span', 'ss-chip ss-c-' + g, t('g_' + g) + ' ' + groups[g].length)); });
      if (!p.rows.length) chips.append(el('span', 'ss-chip', t('empty')));
      box.append(chips);
      ORDER.forEach(([g, ic]) => { if (groups[g].length) box.append(drawGroup(g, ic, groups[g])); });
      box.append(drawBar());
      body.append(box);
      updateBar();
    }

    function drawGroup(g, ic, rows) {
      const sec = el('section', 'ss-group ss-g-' + g);
      const open = !st.collapsed[g];
      const hd = el('button', 'ss-ghead', '', { type: 'button', 'aria-expanded': open ? 'true' : 'false' });
      hd.append(icon(ic, 'ci ss-gi'), el('span', 'ss-gname', t('g_' + g)), el('span', 'ss-gcount', String(rows.length)));
      const warn = rows.filter((r) => r.warnings && r.warnings.length).length; if (warn) hd.append(el('span', 'pill yellow', t('withWarn', { n: warn })));
      const panel = el('div', 'ss-gbody'); panel.hidden = !open;
      hd.addEventListener('click', () => { st.collapsed[g] = !st.collapsed[g]; hd.setAttribute('aria-expanded', st.collapsed[g] ? 'false' : 'true'); panel.hidden = !!st.collapsed[g]; if (!st.collapsed[g] && !panel.dataset.drawn) drawGroupBody(g, rows, panel); });
      sec.append(hd, panel);
      if (open) drawGroupBody(g, rows, panel);
      return sec;
    }
    function drawGroupBody(g, rows, panel) {
      panel.dataset.drawn = '1'; panel.replaceChildren();
      panel.append(el('p', 'ss-help', t('d_' + g)));
      const tbl = el('table', 'ss-table'); const hasPick = g === 'new' || g === 'changed' || g === 'conflict';
      const th = el('thead'), hr = el('tr'); const cols = (hasPick ? [g === 'conflict' ? 'cPickReplace' : 'cPick'] : []).concat(['cRow', 'cCreator', 'cSheet']).concat(g === 'attention' || g === 'skipped' ? [] : ['cNew']).concat(g === 'new' || g === 'unchanged' ? [] : (g === 'attention' || g === 'skipped' ? [] : ['cNow'])).concat(['cNote']);
      cols.forEach((c) => hr.append(el('th', '', t(c), { scope: 'col' }))); th.append(hr);
      const tb = el('tbody'); tbl.append(th, tb);
      const cap = (st.shown[g] || PAGE);
      const add = (from, to) => rows.slice(from, to).forEach((r) => tb.append(rowEl(g, r, cols, hasPick)));
      add(0, cap);
      panel.append(el('div', 'ss-scroll-x', null).appendChild(tbl).parentNode);
      if (rows.length > cap) {
        const more = el('button', 'btn sm ss-more', t('showMore', { n: Math.min(PAGE, rows.length - cap) }), { type: 'button' });
        more.addEventListener('click', () => { const from = st.shown[g] || PAGE, to = from + PAGE; st.shown[g] = to; add(from, to); if (to >= rows.length) more.remove(); else more.textContent = t('showMore', { n: Math.min(PAGE, rows.length - to) }); });
        panel.append(more);
      }
    }
    function rowEl(g, r, cols, hasPick) {
      const tr = el('tr');
      const cell = (label, content, cls) => { const td = el('td', cls || '', typeof content === 'string' ? content : null, { 'data-label': label }); if (content && typeof content !== 'string') td.append(content); return td; };
      if (hasPick) {
        const td = el('td', 'ss-pick', null, { 'data-label': t(g === 'conflict' ? 'cPickReplace' : 'cPick') });
        const cb = el('input', '', '', { type: 'checkbox', 'aria-label': (g === 'conflict' ? t('cPickReplace') : t('cPick')) + ' ' + t('cRow') + ' ' + r.rowNo });
        cb.checked = st.picks.has(r.key); cb.addEventListener('change', () => { if (cb.checked) st.picks.add(r.key); else st.picks.delete(r.key); updateBar(); });
        td.append(cb); tr.append(td);
      }
      tr.append(cell(t('cRow'), String(r.rowNo), 'ss-n'));
      const who = el('div', 'ss-who'); who.append(el('b', '', r.name || r.raw.name || r.raw.handle || '—')); if (r.handle) who.append(el('span', '', r.handle));
      tr.append(cell(t('cCreator'), who));
      const raw = el('div', 'ss-raw'); raw.append(el('span', '', [r.raw.date, r.raw.time].filter(Boolean).join(' ') || '—'));
      const ex = []; if (r.raw.end) ex.push(t('end') + ' ' + r.raw.end); if (r.raw.people) ex.push(t('people') + ' ' + r.raw.people); if (ex.length) raw.append(el('small', '', ex.join(' · ')));
      tr.append(cell(t('cSheet'), raw));
      if (cols.indexOf('cNew') >= 0) tr.append(cell(t('cNew'), r.slot ? slotText(r.slot) : '—', 'ss-t'));
      if (cols.indexOf('cNow') >= 0) tr.append(cell(t('cNow'), r.old ? slotText(r.old) : t('none'), 'ss-t'));
      const note = el('div', 'ss-note'); const wy = why(r); if (wy) note.append(el('span', r.status === 'error' || r.status === 'deferred' ? 'ss-bad' : '', wy));
      (r.warnings || []).forEach((w) => { const k = w === 'year-assumed' ? 'w_year' : w === 'under-24h' ? 'w_24' : 'w_hours'; const wl = el('span', 'ss-warn'); wl.append(icon('alert', 'ss-mini'), el('span', '', t(k))); note.append(wl); });
      { const nc = cell(t('cNote'), note); if (!note.children.length) nc.className = 'ss-empty'; tr.append(nc); }
      return tr;
    }

    function drawBar() {
      const bar = el('div', 'ss-bar');
      const ab = el('button', 'btn primary ss-apply', '', { type: 'button', 'data-busy-off': '1' });
      ab.addEventListener('click', () => runApply());
      bar.append(ab, el('p', 'ss-help', t('applyNote')));
      if (st.prev.rows.some((r) => r.status === 'deferred')) bar.append(el('p', 'ss-help', t('applyCap')));
      return bar;
    }
    const pickedCount = () => { if (!st.prev) return 0; let n = 0; for (const r of st.prev.rows) if ((r.status === 'new' || r.status === 'changed' || r.status === 'conflict') && st.picks.has(r.key)) n++; return n; };
    function updateBar() {
      const ab = body.querySelector('.ss-apply'); if (!ab) return;
      const n = pickedCount(); ab.textContent = n === 0 ? t('applyNone') : n === 1 ? t('applyOne') : t('applyN', { n }); ab.disabled = n === 0 || n > MAXAPPLY || !!st.busy;
      ab.setAttribute('data-count', String(n));
    }

    /* ----- apply and undo ----- */
    async function runApply() {
      if (st.busy || !st.prev) return;
      const replace = [], skip = [];
      st.prev.rows.forEach((r) => { if (r.status === 'conflict') { if (st.picks.has(r.key)) replace.push(r.key); } else if ((r.status === 'new' || r.status === 'changed') && !st.picks.has(r.key)) skip.push(r.key); });
      setBusy('apply'); say('info', t('applying'));
      const r = await call('POST', '/apply', { token: st.prev.token, replace, skip });
      setBusy('');
      if (!r.ok) { say('err', errText(r)); updateBar(); return; }
      const n = (r.counts && r.counts.applied) || 0, tot = (r.results || []).length;
      st.result = { kind: 'apply', rows: r.results || [], runId: r.runId, counts: r.counts };
      st.runId = r.runId; st.prev = null; st.picks = null;
      say('ok', t('appliedSummary', { n, m: tot - n }));
      if (st.settings && st.settings.connected) st.settings.lastRun = { at: new Date().toISOString(), counts: r.counts, runId: r.runId };
      drawBody(); if (st.onChange) st.onChange();
      const h = body.querySelector('.ss-res-title'); if (h) h.focus();
    }
    async function runUndo(runId) {
      if (st.busy) return;
      setBusy('undo'); say('info', t('undoing'));
      const r = await call('POST', '/undo', { runId });
      setBusy('');
      if (!r.ok) { say('err', errText(r)); return; }
      st.result = { kind: 'undo', rows: r.results || [], runId: '', counts: r.counts };
      if (st.settings && st.settings.lastRun) st.settings.lastRun = null;
      say('ok', t('undoDone')); drawBody(); if (st.onChange) st.onChange();
      const h = body.querySelector('.ss-res-title'); if (h) h.focus();
    }
    function drawResult() {
      const res = st.result, box = el('div', 'ss-res');
      box.append(el('h4', 'ss-h ss-res-title', t('result'), { tabindex: '-1' }));
      const tbl = el('table', 'ss-table ss-restable'); const th = el('thead'), hr = el('tr');
      [t('cRow'), t('cCreator'), t('cNew'), t('rCol')].forEach((c, i) => hr.append(el('th', '', c, { scope: 'col' }))); th.append(hr);
      const tb = el('tbody'); tbl.append(th, tb);
      const add = (from, to) => res.rows.slice(from, to).forEach((x) => {
        const tr = el('tr'); const key = (res.kind === 'undo' ? 'u_' : 'r_') + x.result;
        const ok = x.result === 'applied' || x.result === 'undone';
        const lab = (STR[st.lang][key]) || STR.en[key] || x.result;
        tr.append(el('td', 'ss-n', String(x.rowNo || ''), { 'data-label': t('cRow') }), el('td', '', x.handle || '', { 'data-label': t('cCreator') }), el('td', 'ss-t', slotText(x.slot || x.restored) || '—', { 'data-label': t('cNew') }));
        const rd = el('td', '', null, { 'data-label': t('rCol') }); const pl = el('span', 'pill ' + (ok ? 'green' : 'yellow'), lab); rd.append(pl); tr.append(rd); tb.append(tr);
      });
      add(0, PAGE); box.append(el('div', 'ss-scroll-x').appendChild(tbl).parentNode);
      if (res.rows.length > PAGE) { const more = el('button', 'btn sm ss-more', t('showMore', { n: Math.min(PAGE, res.rows.length - PAGE) }), { type: 'button' }); let at = PAGE; more.addEventListener('click', () => { add(at, at + PAGE); at += PAGE; if (at >= res.rows.length) more.remove(); else more.textContent = t('showMore', { n: Math.min(PAGE, res.rows.length - at) }); }); box.append(more); }
      if (res.kind === 'apply' && res.runId) { const ub = el('button', 'btn sm', t('undo'), { type: 'button', 'data-busy-off': '1' }); ub.addEventListener('click', () => runUndo(res.runId)); const pv = el('button', 'btn sm', t('preview'), { type: 'button', 'data-busy-off': '1' }); pv.addEventListener('click', () => { st.result = null; runPreview(); }); const a = el('div', 'ss-actions'); a.append(ub, pv); box.append(a); }
      body.append(box);
    }

    function drawAll() { root.setAttribute('aria-label', t('title')); drawHead(); drawBody(); }
    drawAll();
    return {
      root,
      update(o) {
        const was = st.ready + '|' + st.why;
        st.onChange = o.onChange || null;
        st.ready = !!o.ready; st.why = o.ready ? '' : (o.why === 'none' ? 'dis_none' : o.why === 'loading' ? 'dis_loading' : 'dis_notsent');
        if (was !== st.ready + '|' + st.why) drawBody();
        if (st.ready && !st.loadedSettings) loadSettings();
      },
      _st: st
    };
  }

  /* campaign-ui.js calls this after each draw of the Schedule tab. The card is built once per campaign and put back in
     the new placeholder, so what the person typed and the preview they are reading survive a redraw. */
  function mount(slot, cp, o) {
    if (!slot || !cp || !cp.id) return null;
    let inst = instances.get(cp.id);
    if (!inst) { inst = create(cp.id); instances.set(cp.id, inst); }
    inst.update(o || {});
    if (inst.root.parentNode !== slot) slot.replaceChildren(inst.root);
    return inst;
  }
  return { mount, _parseCol: parseCol, _letter: letter, _STR: STR, _WHY: WHY };
})();
if (typeof window !== 'undefined') window.sheetSyncUI = sheetSyncUI;
