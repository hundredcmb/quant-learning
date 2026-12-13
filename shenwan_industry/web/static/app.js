const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => Array.from(document.querySelectorAll(selector));

// 加权方式显示名（与 index.html 下拉选项严格一致：选项文本 + “涨幅”即为表头），主表“加权涨幅”列头与子表副标题共用
const WEIGHT_LABELS = { total: "总市值加权", total_tr: "总市值加权(全收益)", float: "自由流通市值加权", float_tr: "自由流通市值加权(全收益)", equal: "等权", equal_tr: "等权(全收益)" };

function updateMainPctHeader() {
  // 加权方式已由上方"加权方式"下拉选择器说明, 列头不再叠加口径, 固定为"涨幅"
  $("#main-pct-header").textContent = "涨幅";
}

const state = {
  mode: "daily",
  weight: "float_tr",
  level: 1,
  sampleSpace: "full", // 样本空间: full=全A(默认) / csi1800=中证1800(800+1000) / csi800=中证800, 三档一次全算、前端即时切换
  profitBasis: "attr_ttm", // 净利润口径: attr_ttm=归母-TTM(默认) / attr_dynamic=归母-动态 / deduct_ttm=扣非-TTM / deduct_dynamic=扣非-动态, 后端一次算四口径、此处仅切换显示(列头固定"PE"/"净利润同比")
  roeAlgo: "waa", // ROE算法: waa=加权平均(当前唯一档), 字段名带算法段 roe_waa_{basis}, ROE 分子随"净利润口径"联动
  divBasis: "est", // 股东回报率口径: est=TTM估算股息率(默认) / static=静态股息率 / est_bb=TTM估算股息+注销率 / static_bb=静态股息+注销率(两个合并口径共用同一份台阶法注销分量, 台阶缓存未就绪时该两口径无值), 字段 div_{basis}
  jobId: null,
  pollTimer: null,
  result: null,
  jobSnapshot: null,
  mainSort: { key: "pct", dir: "desc" },
  subRows: [],
  subSort: { key: "pct_chg", dir: "desc" },
  currentIndustry: null,
  klineData: null,
  klineSubchart: "amount",
  klineChart: null,
  klineIsStock: false, // 当前 K 线来源：true=个股(daily)，false=行业指数(sw_daily)
  availableIndexes: null, // Set|null: 可查看 K 线的行业指数代码；null 表示未加载/失败（回退仅 L1 可点击）
  klineValuation: null, // 当前弹窗的估值序列缓存 {indexCode, series:{pe:{日期:值|null}, pb:{...}}}; 弹窗关闭清空
  klineValuationTimer: null, // 估值计算状态轮询句柄(setInterval)
};

document.addEventListener("DOMContentLoaded", () => {
  setDefaultDates();
  refreshConfigButton();
  bindEvents();
  setMode();
  updateSortArrows("#main-table", state.mainSort);
  loadAvailableIndexes();
});

function loadAvailableIndexes() {
  fetch("/api/index/available")
    .then(handleFetchError)
    .then((data) => {
      state.availableIndexes = new Set(data.codes || []);
    })
    .catch(() => {
      state.availableIndexes = null; // 失败保持仅 L1 可点击
    });
}

function refreshConfigButton() {
  fetch("/api/config")
    .then(handleFetchError)
    .then((data) => {
      const btn = $("#config-btn");
      btn.textContent = data.configured ? "数据配置" : "数据配置 · 未设置";
      btn.classList.toggle("unset", !data.configured);
    })
    .catch(() => {
      const btn = $("#config-btn");
      btn.textContent = "数据配置 · 读取失败";
      btn.classList.add("unset");
    });
}

function openConfigPanel() {
  setTokenStatus("正在读取配置...");
  showElement("#config-panel");
  $("#token-input").focus();
  fetch("/api/config")
    .then(handleFetchError)
    .then((data) => {
      if (data.configured) {
        setTokenStatus(`已保存 token（${data.token_mask}）`, "ok");
      } else {
        setTokenStatus("尚未配置 token，请填写后保存", "err");
      }
    })
    .catch((error) => setTokenStatus(`读取配置失败: ${error.message}`, "err"));
}

function closeConfigPanel() {
  hideElement("#config-panel");
}

function saveToken() {
  const token = $("#token-input").value.trim();
  const saveBtn = $("#token-save-btn");
  saveBtn.disabled = true;
  fetch("/api/config", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token }),
  })
    .then(handleFetchError)
    .then(() => {
      $("#token-input").value = "";
      refreshConfigButton();
      setTokenStatus(token ? "已保存，下次查询将使用新 token" : "已清除 token", "ok");
    })
    .catch((error) => setTokenStatus(`保存失败: ${error.message}`, "err"))
    .finally(() => {
      saveBtn.disabled = false;
    });
}

function testToken() {
  const testBtn = $("#token-test-btn");
  testBtn.disabled = true;
  setTokenStatus("正在测试...");
  fetch("/api/config/test", { method: "POST" })
    .then(handleFetchError)
    .then((data) => {
      setTokenStatus(data.message, data.ok ? "ok" : "err");
    })
    .catch((error) => setTokenStatus(`测试失败: ${error.message}`, "err"))
    .finally(() => {
      testBtn.disabled = false;
    });
}

function setTokenStatus(message, cls) {
  const status = $("#token-status");
  status.textContent = message;
  status.className = cls ? `token-status ${cls}` : "token-status";
}

function setDefaultDates() {
  const now = new Date();
  setPreviousMonthDefaults(now);
  $("#daily-date").value = toInputDate(previousWeekday(now));

  fetch("/api/defaults")
    .then(handleFetchError)
    .then((data) => {
      if (data.daily_date) {
        $("#daily-date").value = data.daily_date;
      }
      if (data.range_start) {
        $("#range-start").value = data.range_start;
      }
      if (data.range_end) {
        $("#range-end").value = data.range_end;
      }
    })
    .catch(() => {
      // 后端或网络不可用时保留本地工作日兜底值。
    });
}

function setPreviousMonthDefaults(now) {
  const firstOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
  const lastOfPrevMonth = new Date(firstOfMonth);
  lastOfPrevMonth.setDate(0);
  const firstOfPrevMonth = new Date(lastOfPrevMonth);
  firstOfPrevMonth.setDate(1);
  $("#range-start").value = toInputDate(firstOfPrevMonth);
  $("#range-end").value = toInputDate(lastOfPrevMonth);
}

function previousWeekday(now) {
  const candidate = new Date(now);
  candidate.setDate(candidate.getDate() - 1);
  while (candidate.getDay() === 0 || candidate.getDay() === 6) {
    candidate.setDate(candidate.getDate() - 1);
  }
  return candidate;
}

function toInputDate(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function bindEvents() {
  $$('input[name="mode"]').forEach((radio) => {
    radio.addEventListener("change", () => {
      state.mode = document.querySelector('input[name="mode"]:checked').value;
      setMode();
    });
  });

  $("#weight").addEventListener("change", (event) => {
    state.weight = event.target.value;
    updateMainPctHeader();
    if (state.result) {
      renderMainTable();
    }
  });

  $("#level").addEventListener("change", (event) => {
    state.level = Number(event.target.value);
    if (state.result) {
      renderMainTable();
    }
  });

  $("#sample-space").addEventListener("change", (event) => {
    state.sampleSpace = event.target.value;
    if (state.result) {
      renderMainTable();
    }
  });

  $("#profit-basis").addEventListener("change", (event) => {
    state.profitBasis = event.target.value;
    if (state.result) {
      renderMainTable();
    }
    // 成分股弹窗打开时同步切换个股 PE 口径
    if (!$("#sub-panel").classList.contains("hidden")) {
      renderSubTable();
    }
  });

  $("#roe-algo").addEventListener("change", (event) => {
    state.roeAlgo = event.target.value;
    if (state.result) {
      renderMainTable();
    }
    if (!$("#sub-panel").classList.contains("hidden")) {
      renderSubTable();
    }
  });

  $("#div-basis").addEventListener("change", (event) => {
    state.divBasis = event.target.value;
    if (state.result) {
      renderMainTable();
    }
    if (!$("#sub-panel").classList.contains("hidden")) {
      renderSubTable();
    }
  });

  $("#query-btn").addEventListener("click", submit);
  $("#cancel-btn").addEventListener("click", cancelTask);
  $("#config-btn").addEventListener("click", openConfigPanel);
  $("#config-close").addEventListener("click", closeConfigPanel);
  $("#token-save-btn").addEventListener("click", saveToken);
  $("#token-test-btn").addEventListener("click", testToken);
  $("#sub-close").addEventListener("click", closeSubPanel);
  $("#kline-close").addEventListener("click", closeKlinePanel);
  $("#result-back-btn").addEventListener("click", backToQuery);
  $("#valuation-refresh-btn").addEventListener("click", refreshValuationSeries);

  $("#kline-subchart").addEventListener("change", (event) => {
    state.klineSubchart = event.target.value;
    if (state.klineData && state.klineChart) {
      updateKlineSubchart();
    }
    if (isValuationMode()) {
      syncKlineValuation();
    } else {
      stopValuationPoll();
      hideValuationOverlay();
    }
  });
  $("#kline-valuation-btn").addEventListener("click", startValuationQuery);

  window.addEventListener("resize", () => {
    if (state.klineChart) {
      state.klineChart.resize();
      state.klineChart.setOption({ grid: buildKlineGrid(state.klineChart.getHeight()) });
      positionKlineSubchart(state.klineChart);
    }
  });

  bindSortableHeaders("#main-table", state.mainSort, renderMainTable);
  bindSortableHeaders("#sub-table", state.subSort, renderSubTable);
  $("#main-tbody").addEventListener("click", handleMainTableClick);
  $("#sub-tbody").addEventListener("click", handleSubTableClick);
}

function setMode() {
  const isDaily = state.mode === "daily";
  $("#daily-field").classList.toggle("hidden", !isDaily);
  $$(".range-field").forEach((el) => el.classList.toggle("hidden", isDaily));
  // 净利润口径/ROE算法/股东回报率口径: 单日与区间榜均有财务指标列(区间=末交易日时点值); PE/PB/ROE/回报率/
  // 净利润同比均随加权方式切换市值口径(等权显示"—", 同比 2026-08-30 起加入此列)
}

function submit() {
  clearTimeout(state.pollTimer);
  state.pollTimer = null;
  state.result = null;
  state.jobSnapshot = null;
  hideElement("#result-panel");
  hideElement("#error-panel");
  hideElement("#cancel-btn");

  const payload = state.mode === "daily" ? buildDailyPayload() : buildRangePayload();
  if (!payload) {
    return;
  }

  showElement("#progress-panel");
  updateProgress(0, "提交任务", "正在提交任务", "");
  $("#query-btn").disabled = true;

  fetch(`/api/rankings/${state.mode}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  })
    .then(handleFetchError)
    .then((data) => {
      state.jobId = data.job_id;
      $("#cancel-btn").disabled = false;
      showElement("#cancel-btn");
      startPolling();
    })
    .catch((error) => {
      $("#query-btn").disabled = false;
      showError(error.message);
    });
}

function buildDailyPayload() {
  const date = $("#daily-date").value;
  if (!date) {
    showError("请选择日期");
    return null;
  }
  return { date };
}

function buildRangePayload() {
  const startDate = $("#range-start").value;
  const endDate = $("#range-end").value;
  if (!startDate || !endDate) {
    showError("请选择区间开始日期和结束日期");
    return null;
  }
  if (startDate > endDate) {
    showError("开始日期不能晚于结束日期");
    return null;
  }
  return { start_date: startDate, end_date: endDate };
}

function startPolling() {
  state.pollTimer = setTimeout(pollJob, 600);
}

function pollJob() {
  fetch(`/api/jobs/${state.jobId}`)
    .then(handleFetchError)
    .then((data) => {
      state.jobSnapshot = data;
      if (data.status === "queued" || data.status === "running") {
        const message = data.queue_position > 0 ? `排队中，前方还有 ${data.queue_position} 个任务` : data.message;
        updateProgress(data.progress, data.phase, message, data.message);
        startPolling();
        return;
      }

      if (data.status === "success") {
        clearTimeout(state.pollTimer);
        state.pollTimer = null;
        hideElement("#progress-panel");
        hideElement("#cancel-btn");
        $("#query-btn").disabled = false;
        state.result = data.result;
        renderResult();
        return;
      }

      if (data.status === "cancelled") {
        clearTimeout(state.pollTimer);
        state.pollTimer = null;
        hideElement("#progress-panel");
        hideElement("#cancel-btn");
        $("#query-btn").disabled = false;
        showError("任务已取消");
        return;
      }

      if (data.status === "error") {
        clearTimeout(state.pollTimer);
        state.pollTimer = null;
        $("#query-btn").disabled = false;
        hideElement("#progress-panel");
        hideElement("#cancel-btn");
        showError(data.error || "任务执行失败");
      }
    })
    .catch((error) => {
      clearTimeout(state.pollTimer);
      state.pollTimer = null;
      $("#query-btn").disabled = false;
      hideElement("#cancel-btn");
      showError(error.message);
    });
}

function cancelTask() {
  if (!state.jobId) {
    return;
  }
  $("#cancel-btn").disabled = true;
  fetch(`/api/jobs/${state.jobId}/cancel`, { method: "POST" })
    .then(handleFetchError)
    .catch((error) => {
      $("#cancel-btn").disabled = false;
      showError(error.message);
    });
}

function renderResult() {
  if (!state.result) {
    return;
  }

  const baseText = state.result.mode === "daily"
    ? `单日排行 · ${formatDateText(state.result.date)}`
    : `区间排行 · ${formatDateText(state.result.start_date)} ~ ${formatDateText(state.result.end_date)}`;
  const elapsed = elapsedText(state.jobSnapshot);
  $("#summary-text").textContent = elapsed ? `${baseText} · ${elapsed}` : baseText;
  $("#result-back-btn").classList.remove("hidden");
  const refreshBtn = $("#valuation-refresh-btn");
  refreshBtn.classList.remove("hidden");
  refreshBtn.disabled = false;
  refreshBtn.textContent = "刷新历史估值数据";
  showElement("#result-panel");
  renderMainTable();
}

function renderMainTable() {
  if (!state.result) {
    return;
  }

  const level = String(state.level);
  // 样本空间档(三档一次全算, 切换即时显示; 档缺失=该次任务未算(如快照拉取失败降级)显示空表)
  const levelsForSample = (state.result.levels || {})[state.sampleSpace];
  const sourceRows = (levelsForSample || {})[level] || [];
  const pctField = { total: "total_weighted_pct", total_tr: "total_tr_weighted_pct", float: "float_weighted_pct", float_tr: "float_tr_weighted_pct", equal: "equal_weighted_pct", equal_tr: "equal_tr_weighted_pct" }[state.weight] || "float_weighted_pct";
  const countField = { total: "total_constituent_count", total_tr: "total_tr_constituent_count", float: "float_constituent_count", float_tr: "float_tr_constituent_count", equal: "equal_constituent_count", equal_tr: "equal_tr_constituent_count" }[state.weight] || "float_constituent_count";
  // 财务指标单列随加权方式切换市值口径(free/total)、随"净利润口径"下拉切换利润口径
  // (pe_{basis}_*=归母/扣非 × TTM/动态四套字段, 后端一次全部返回): 等权无定义(undefined -> "—")
  const peFields = {
    attr_ttm: { total: "pe_attr_ttm_total", total_tr: "pe_attr_ttm_total", float: "pe_attr_ttm_float", float_tr: "pe_attr_ttm_float" },
    attr_dynamic: { total: "pe_attr_dynamic_total", total_tr: "pe_attr_dynamic_total", float: "pe_attr_dynamic_float", float_tr: "pe_attr_dynamic_float" },
    deduct_ttm: { total: "pe_deduct_ttm_total", total_tr: "pe_deduct_ttm_total", float: "pe_deduct_ttm_float", float_tr: "pe_deduct_ttm_float" },
    deduct_dynamic: { total: "pe_deduct_dynamic_total", total_tr: "pe_deduct_dynamic_total", float: "pe_deduct_dynamic_float", float_tr: "pe_deduct_dynamic_float" },
  };
  const peField = (peFields[state.profitBasis] || peFields.attr_ttm)[state.weight] || null;
  const pbField = { total: "pb_total", total_tr: "pb_total", float: "pb_float", float_tr: "pb_float" }[state.weight] || null;
  // 市值口径段: 加权方式 -> 字段后缀(等权无市值权重 -> undefined, 该列与 PE/PB 一致显示"—")
  const mvKind = { total: "total", total_tr: "total", float: "float", float_tr: "float" }[state.weight];
  const rows = sourceRows.map((row, index) => ({
    ...row,
    rank: index + 1,
    pct: row[pctField],
    count: row[countField],
    pe: peField ? row[peField] : undefined,
    pb: pbField ? row[pbField] : undefined,
    growth: mvKind ? row[`profit_growth_${state.profitBasis}_${mvKind}`] : undefined, // 净利润同比随"净利润口径"下拉 + 加权方式双口径(2026-08-30: float=分摊/total=全值, 等权与 PE/PB 一致显示"—")
    roe: mvKind ? row[`roe_${state.roeAlgo}_${state.profitBasis}_${mvKind}`] : undefined, // ROE 随加权方式切换市值口径 + "ROE算法"/"净利润口径"两下拉(等权无值)
    div: mvKind ? row[`div_${state.divBasis}_${mvKind}`] : undefined, // 回报率(股息率分量)随加权方式切换市值口径 + "股东回报率口径"下拉(等权无值)
  }));
  sortRows(rows, state.mainSort);
  rows.forEach((row, index) => {
    row.rank = index + 1;
  });

  $("#table-title").textContent = `申万${["", "一", "二", "三"][state.level] || state.level}级行业排行`;
  // 区间榜财务指标为"区间末交易日时点值"(涨幅=区间累计、指标=区间末收盘快照), 表头外注明口径
  $("#table-count").textContent = state.result.mode === "range"
    ? `共 ${rows.length} 个行业 · 财务指标为区间末交易日时点值`
    : `共 ${rows.length} 个行业`;
  updateMainPctHeader();
  updateSortArrows("#main-table", state.mainSort);

  const tbody = $("#main-tbody");
  tbody.innerHTML = "";
  rows.forEach((row) => {
    const tr = document.createElement("tr");
    // 有官方指数日线的行业才可点击查看 K 线（仅行业名称列可点；L1 全覆盖，
    // L2/L3 按可用性集合判定；可用性未加载成功时回退为仅 L1 可点击，与旧行为一致）
    const hasKline = state.availableIndexes
      ? state.availableIndexes.has(row.index_code)
      : state.level === 1;
    const industryNameHtml = hasKline
      ? `<a class="index-link" data-kline-code="${escapeHtml(row.index_code)}">${escapeHtml(row.industry_name)}</a>`
      : escapeHtml(row.industry_name);
    // 成分股数量 >0 时数字可点击，点击查看成分股（入口同原"查看成分股"按钮）
    const countHtml = Number(row.count) > 0
      ? `<a class="index-link" data-index-code="${escapeHtml(row.index_code)}" data-industry-name="${escapeHtml(row.industry_name)}">${row.count}</a>`
      : String(row.count);
    tr.innerHTML = `
      <td>${row.rank}</td>
      <td>${industryNameHtml}</td>
      <td class="${pctClass(row.pct)}">${formatPct(row.pct)}</td>
      <td>${formatMetric(row.pe, "亏损")}</td>
      <td>${formatMetric(row.pb, "资不抵债")}</td>
      <td>${formatRoe(row.roe)}</td>
      <td>${formatDividend(row.div)}</td>
      <td class="${growthClass(row.growth)}">${formatGrowth(row.growth)}</td>
      <td>${countHtml}</td>
    `;
    tbody.appendChild(tr);
  });
  fitIndustryNameColumn(rows);
}

// 行业名称列宽策略: 一级/二级/三级统一按"三级最长行业名称"测量设宽, 各级列宽一致不随层级跳变
// (三级名称最长, 以此为基准; 表格撑满, 剩余空间由其他列吸收)
function fitIndustryNameColumn(rows) {
  const th = $("#main-name-header");
  if (!th) {
    return;
  }
  // 当前为三级直接用本次行, 一/二级从结果数据取三级行作基准
  const level3Rows = state.level === 3 ? rows : (state.result.levels["3"] || []);
  let longest = "";
  for (const row of level3Rows) {
    const name = String(row.industry_name || "");
    if (name.length > longest.length) {
      longest = name;
    }
  }
  if (!longest) {
    return;
  }
  const span = document.createElement("span");
  span.style.cssText = "visibility:hidden;position:absolute;white-space:nowrap;font-size:14px;padding:0 14px;";
  span.textContent = longest;
  document.body.appendChild(span);
  const width = span.getBoundingClientRect().width;
  span.remove();
  th.style.width = `${Math.ceil(width)}px`;
}

function handleMainTableClick(event) {
  const klineLink = event.target.closest("[data-kline-code]");
  if (klineLink) {
    openKlinePanel(klineLink.dataset.klineCode, klineLink.textContent.trim(), false);
    return;
  }

  const button = event.target.closest("[data-index-code]");
  if (!button) {
    return;
  }
  openSubPanel(button.dataset.indexCode, button.dataset.industryName);
}

function handleSubTableClick(event) {
  const klineLink = event.target.closest("[data-kline-code]");
  if (klineLink) {
    openKlinePanel(klineLink.dataset.klineCode, klineLink.textContent.trim(), true);
  }
}

function openSubPanel(indexCode, industryName) {
  state.currentIndustry = { indexCode, industryName };
  state.subRows = [];
  // 原地修改排序状态(不重新赋值), 保持 bindSortableHeaders 闭包引用的对象一致
  state.subSort.key = "pct_chg";
  state.subSort.dir = "desc";
  $("#sub-title").textContent = `${industryName} · 成分股`;
  const weightLabel = WEIGHT_LABELS[state.weight] || WEIGHT_LABELS.float;
  $("#sub-subtitle").textContent = `${indexCode} · ${weightLabel}`;
  $("#sub-tbody").innerHTML = "";
  hideElement("#sub-error");
  showElement("#sub-loading");
  showElement("#sub-panel");
  updateModalScrollLock();
  updateSortArrows("#sub-table", state.subSort);

  fetch(`/api/jobs/${state.jobId}/constituents/${state.level}/${encodeURIComponent(indexCode)}?weight=${state.weight}&sample=${state.sampleSpace}`)
    .then(handleFetchError)
    .then((data) => {
      state.subRows = data.rows || [];
      hideElement("#sub-loading");
      renderSubTable();
    })
    .catch((error) => {
      hideElement("#sub-loading");
      $("#sub-error").textContent = error.message;
      showElement("#sub-error");
    });
}

function renderSubTable() {
  // PE/净利润同比列随"净利润口径"下拉取值并合成为排序字段(与主表同法), 保证排序与显示同口径
  const peKey = `pe_${state.profitBasis}`;
  const growthKey = `profit_growth_${state.profitBasis}`;
  const roeKey = `roe_${state.roeAlgo}_${state.profitBasis}`;
  const divKey = `div_${state.divBasis}`;
  const rows = state.subRows.map((row) => ({ ...row, pe: row[peKey], growth: row[growthKey], roe: row[roeKey], div: row[divKey] }));
  sortRows(rows, state.subSort);
  // 排名列(表头无 data-sort 不可排序——对排名排序是未定义行为): 序号随当前排序顺序编号
  rows.forEach((row, index) => {
    row.rank = index + 1;
  });
  updateSortArrows("#sub-table", state.subSort);

  const tbody = $("#sub-tbody");
  tbody.innerHTML = "";
  rows.forEach((row) => {
    const tr = document.createElement("tr");
    // 成分股名称可点击查看个股前复权 K 线
    const nameHtml = `<a class="index-link" data-kline-code="${escapeHtml(row.ts_code)}">${escapeHtml(row.name)}</a>`;
    tr.innerHTML = `
      <td>${row.rank}</td>
      <td>${nameHtml}</td>
      <td class="${pctClass(row.pct_chg)}">${formatPct(row.pct_chg)}</td>
      <td>${formatPrice(row.close)}</td>
      <td>${formatAmountColumn(row.amount)}</td>
      <td>${formatCircMv(row.total_mv)}</td>
      <td>${formatCircMv(row.free_mv)}</td>
      <td>${formatMetric(row.pe, "亏损")}</td>
      <td>${formatMetric(row.pb, "资不抵债")}</td>
      <td>${formatRoe(row.roe)}</td>
      <td>${formatDividend(row.div)}</td>
      <td class="${growthClass(row.growth)}">${formatGrowth(row.growth)}</td>
    `;
    tbody.appendChild(tr);
  });
}

function closeSubPanel() {
  hideElement("#sub-panel");
  updateModalScrollLock();
  state.currentIndustry = null;
  state.subRows = [];
}

function openKlinePanel(indexCode, industryName, isStock = false) {
  state.klineData = null;
  state.klineIsStock = isStock;
  state.klineSubchart = "amount";
  state.klineValuation = null;
  stopValuationPoll();
  hideValuationOverlay();
  const subchartSelect = $("#kline-subchart");
  if (subchartSelect) {
    subchartSelect.value = "amount";
  }
  // 估值走势(PE/PB)仅行业指数支持——个股 K 线隐藏这两个选项
  $$("#kline-subchart option.valuation-opt").forEach((opt) => {
    opt.hidden = isStock;
  });
  $("#kline-title").textContent = industryName;
  $("#kline-subtitle").textContent = indexCode;
  if (state.klineChart) {
    state.klineChart.dispose();
    state.klineChart = null;
  }
  hideElement("#kline-error");
  showElement("#kline-loading");
  showElement("#kline-panel");
  updateModalScrollLock();

  const url = isStock
    ? `/api/stock/${encodeURIComponent(indexCode)}/kline`
    : `/api/index/${encodeURIComponent(indexCode)}/kline`;
  fetch(url)
    .then(handleFetchError)
    .then((data) => {
      state.klineData = data;
      hideElement("#kline-loading");
      renderKlineChart();
    })
    .catch((error) => {
      hideElement("#kline-loading");
      $("#kline-error").textContent = error.message;
      showElement("#kline-error");
    });
}

function closeKlinePanel() {
  hideElement("#kline-panel");
  updateModalScrollLock();
  state.klineData = null;
  state.klineValuation = null;
  stopValuationPoll();
  hideValuationOverlay();
  if (state.klineChart) {
    state.klineChart.dispose();
    state.klineChart = null;
  }
}

function renderKlineChart() {
  if (!state.klineData || !window.echarts) {
    return;
  }

  const bars = state.klineData.bars || [];
  if (bars.length === 0) {
    $("#kline-error").textContent = "暂无 K 线数据";
    showElement("#kline-error");
    return;
  }

  if (state.klineChart) {
    state.klineChart.dispose();
  }
  const container = document.getElementById("kline-chart");
  const chart = window.echarts.init(container);
  state.klineChart = chart;
  // 弹窗刚显示时布局可能未完成，等下一帧按真实容器尺寸重排，避免画布与窗口大小不一致
  requestAnimationFrame(() => {
    chart.resize();
    chart.setOption({ grid: buildKlineGrid(chart.getHeight()) });
    positionKlineSubchart(chart);
  });

  const dates = bars.map((bar) => formatDateText(bar.date));
  const candleData = bars.map((bar) => [bar.open, bar.close, bar.low, bar.high]);
  // 副图指标(成交额/成交量=柱状, PE/PB=估值走势线)统一由 buildSubchartSpec 构建
  const subSpec = buildSubchartSpec(bars);

  chart.setOption({
    animation: false,
    tooltip: {
      trigger: "axis",
      axisPointer: { type: "cross" },
      formatter: buildKlineTooltipFormatter(bars, subSpec.kind),
    },
    axisPointer: {
      link: [{ xAxisIndex: "all" }],
    },
    grid: buildKlineGrid(chart.getHeight()),
    xAxis: [
      {
        type: "category",
        data: dates,
        boundaryGap: true,
        axisLine: { lineStyle: { color: "#cbd5e1" } },
        axisLabel: { show: false },
        min: "dataMin",
        max: "dataMax",
      },
      {
        type: "category",
        gridIndex: 1,
        data: dates,
        boundaryGap: true,
        axisLine: { lineStyle: { color: "#cbd5e1" } },
        axisLabel: { show: true },
        min: "dataMin",
        max: "dataMax",
      },
    ],
    yAxis: [
      {
        scale: true,
        splitLine: { lineStyle: { color: "#edf0f4" } },
        axisLabel: { color: "#64748b" },
      },
      {
        gridIndex: 1,
        scale: true,
        show: false,
        splitLine: { show: false },
      },
    ],
    graphic: [
      {
        id: "sub-max",
        type: "text",
        left: 76,
        top: "68.5%",
        style: {
          text: subSpec.maxText == null ? "—" : subSpec.maxText,
          fill: "#64748b",
          font: "12px sans-serif",
        },
      },
    ],
    dataZoom: [
      {
        type: "inside",
        xAxisIndex: [0, 1],
        start: Math.max(0, 100 - (250 / bars.length) * 100),
        end: 100,
      },
      {
        type: "slider",
        xAxisIndex: [0, 1],
        bottom: 4,
        height: 24,
        start: Math.max(0, 100 - (250 / bars.length) * 100),
        end: 100,
      },
    ],
    series: [
      {
        name: "K线",
        type: "candlestick",
        data: candleData,
        itemStyle: {
          color: "#d92d20",
          color0: "#12995b",
          borderColor: "#d92d20",
          borderColor0: "#12995b",
        },
      },
      subSpec.series,
    ],
  });
}

function buildKlineGrid(chartH) {
  // 副图高度按容器实际尺寸动态计算：底部恒定贴住日期标签+拖动条区域(52px)，
  // 使日期与拖动条的间隙不随窗口大小变化（固定约 2px）
  const subTop = chartH * 0.705;
  return [
    { left: 70, right: 24, top: 30, height: "53%" },
    { left: 70, right: 24, top: "70.5%", height: chartH - 52 - subTop },
  ];
}

function positionKlineSubchart(chart) {
  const select = $("#kline-subchart");
  if (!select) {
    return;
  }
  try {
    const gridComp = chart.getModel().getComponent("grid");
    const grid = Array.isArray(gridComp) ? gridComp[0] : gridComp;
    const chartEl = document.getElementById("kline-chart");
    const bodyEl = document.querySelector(".kline-body");
    if (grid && grid.coordinateSystem && chartEl && bodyEl) {
      const rect = grid.coordinateSystem.getRect();
      const chartRect = chartEl.getBoundingClientRect();
      const bodyRect = bodyEl.getBoundingClientRect();
      const chartH = chart.getHeight();
      const subTop = chartH * 0.705;
      const centerY = (rect.y + rect.height + subTop) / 2;
      select.style.top = `${chartRect.top - bodyRect.top + centerY - select.offsetHeight / 2}px`;
      select.style.left = `${chartRect.left - bodyRect.left + rect.x + 4}px`;
    }
  } catch (err) {
    // 布局未就绪时保留 CSS 默认位置（左上角），不阻塞渲染
  }
  positionKlineValuationOverlay(chart);
}

function positionKlineValuationOverlay(chart) {
  // 估值查询覆盖层定位到**副图栅格(index=1)中心**（CSS 默认 79% 仅作布局未就绪时的近似兜底）
  const overlay = $("#kline-valuation-overlay");
  if (!overlay || !chart || overlay.classList.contains("hidden")) {
    return;
  }
  try {
    const grid = chart.getModel().getComponent("grid", 1);
    const chartEl = document.getElementById("kline-chart");
    const bodyEl = document.querySelector(".kline-body");
    if (grid && grid.coordinateSystem && chartEl && bodyEl) {
      const rect = grid.coordinateSystem.getRect();
      const chartRect = chartEl.getBoundingClientRect();
      const bodyRect = bodyEl.getBoundingClientRect();
      overlay.style.top = `${chartRect.top - bodyRect.top + rect.y + rect.height / 2}px`;
      overlay.style.left = `${chartRect.left - bodyRect.left + rect.x + rect.width / 2}px`;
    }
  } catch (err) {
    // 布局未就绪时保留 CSS 默认位置，不阻塞渲染
  }
}

function buildKlineTooltipFormatter(bars, kind) {
  return (params) => {
    const candle = params.find((item) => item.seriesType === "candlestick");
    if (!candle) {
      return "";
    }
    const index = candle.dataIndex;
    const bar = bars[index];
    // 副图行: 成交额/成交量=当日量额; PE/PB=估值走势(键缺失=窗口外/未算"—"、null=亏损/资不抵债)
    let subLabel;
    let subText;
    if (kind === "pe" || kind === "pb") {
      const map = valuationMapFor(kind);
      subLabel = kind.toUpperCase();
      const raw = Object.prototype.hasOwnProperty.call(map, bar.date) ? map[bar.date] : undefined;
      subText =
        raw === undefined
          ? "—"
          : raw === null
            ? kind === "pe"
              ? "亏损"
              : "资不抵债"
            : Number(raw).toFixed(2);
    } else {
      const isAmount = kind === "amount";
      subLabel = isAmount ? "成交额" : "成交量";
      const raw = isAmount ? bar.amount : bar.vol;
      // 个股 daily: amount 千元→万元(/10)、vol 手→万股(/100)；行业 sw_daily 已是万元/万股
      const scale = state.klineIsStock ? (isAmount ? 0.1 : 0.01) : 1;
      const scaled = raw == null ? null : raw * scale;
      subText = isAmount ? formatAmount(scaled) : formatVolume(scaled);
    }
    // pre_close 缺失/为 0 时涨幅显示 "—"（除零保护）
    const pct =
      bar.pre_close && bar.close != null
        ? ((bar.close - bar.pre_close) / bar.pre_close) * 100
        : null;
    return [
      `<strong>${formatDateText(bar.date)}</strong>`,
      `开盘：${formatNumber(bar.open)}`,
      `最高：${formatNumber(bar.high)}`,
      `最低：${formatNumber(bar.low)}`,
      `收盘：${formatNumber(bar.close)}`,
      `涨幅：${formatPct(pct)}`,
      `${subLabel}：${subText}`,
    ].join("<br>");
  };
}

function buildSubchartSpec(bars) {
  // 副图指标统一构建(renderKlineChart 全量与 updateKlineSubchart 增量共用):
  // amount/vol = 红涨绿跌柱状; pe/pb = 估值走势折线(窗口外/未算=null 断线, 亏损日 null 断线)
  const kind = state.klineSubchart;
  if (kind === "pe" || kind === "pb") {
    const map = valuationMapFor(kind);
    const values = bars.map((bar) =>
      Object.prototype.hasOwnProperty.call(map, bar.date) ? map[bar.date] : null
    );
    const valid = values.filter((value) => value != null && Number.isFinite(Number(value)));
    return {
      kind,
      maxText: valid.length ? Math.max(...valid).toFixed(2) : null,
      series: {
        name: kind === "pe" ? "PE(自由流通·归母TTM)" : "PB(自由流通)",
        type: "line",
        xAxisIndex: 1,
        yAxisIndex: 1,
        data: values,
        connectNulls: false,
        showSymbol: false,
        lineStyle: { width: 1.5, color: "#2563eb" },
        itemStyle: { color: "#2563eb" },
      },
    };
  }
  const isAmount = kind === "amount";
  const values = bars.map((bar) => {
    const raw = isAmount ? bar.amount : bar.vol;
    // 个股 daily: amount 千元→万元(/10)、vol 手→万股(/100)；行业 sw_daily 已是万元/万股
    const scale = state.klineIsStock ? (isAmount ? 0.1 : 0.01) : 1;
    return raw == null ? null : raw * scale;
  });
  const colors = bars.map((bar) => {
    if (bar.close >= bar.open) {
      return "#d92d20";
    }
    return "#12995b";
  });
  const valid = values.filter((value) => value != null && Number.isFinite(Number(value)));
  return {
    kind,
    maxText: valid.length ? formatAxisMax(Math.max(...valid)) : null,
    series: {
      name: isAmount ? "成交额" : "成交量",
      type: "bar",
      xAxisIndex: 1,
      yAxisIndex: 1,
      data: values,
      itemStyle: { color: (params) => colors[params.dataIndex] },
    },
  };
}

function updateKlineSubchart() {
  if (!state.klineData || !state.klineChart) {
    return;
  }
  const bars = state.klineData.bars || [];
  const spec = buildSubchartSpec(bars);
  // 副图 series 完整对象下发(含 xAxisIndex/yAxisIndex/type): bar→line 类型切换时 ECharts
  // 按新选项重建组件, 漏写轴索引会回退默认 0 画进主图
  state.klineChart.setOption({
    tooltip: {
      formatter: buildKlineTooltipFormatter(bars, spec.kind),
    },
    series: [{}, spec.series],
    graphic: {
      id: "sub-max",
      style: { text: spec.maxText == null ? "—" : spec.maxText },
    },
  });
}

// ---------- 估值走势(PE/PB 副图指标): 后台计算 + 进度轮询 + 覆盖层 ----------

function isValuationMode() {
  // PE/PB 副图模式(仅行业指数; 个股 K 线已隐藏选项且切回 amount)
  return state.klineSubchart === "pe" || state.klineSubchart === "pb";
}

function valuationMapFor(kind) {
  // 当前缓存序列 {日期: 值|null}(null=亏损/资不抵债); 未就绪返回空对象(全 null 断线)
  if (kind !== "pe" && kind !== "pb") {
    return {};
  }
  return (state.klineValuation && state.klineValuation.series && state.klineValuation.series[kind]) || {};
}

function syncKlineValuation() {
  // 切到 PE/PB(或数据就位)时同步状态: 已就绪直接画, 否则按后端状态驱动覆盖层
  if (state.klineIsStock || !state.klineData) {
    return;
  }
  const indexCode = state.klineData.index_code;
  if (
    state.klineValuation &&
    state.klineValuation.indexCode === indexCode &&
    isValuationMode()
  ) {
    // 弹窗内切换指标复用同一份序列, 不重复请求
    hideValuationOverlay();
    return;
  }
  fetch(`/api/index/${encodeURIComponent(indexCode)}/valuation`)
    .then(handleFetchError)
    .then((data) => {
      if (state.klineData && state.klineData.index_code === indexCode && isValuationMode()) {
        applyValuationStatus(data);
      }
    })
    .catch((error) => showValuationButton(error.message));
}

function applyValuationStatus(data) {
  const indexCode = state.klineData ? state.klineData.index_code : null;
  if (!indexCode || !isValuationMode()) {
    return;
  }
  if (data.state === "ready") {
    state.klineValuation = { indexCode, series: data.series || {} };
    stopValuationPoll();
    hideValuationOverlay();
    updateKlineSubchart();
    return;
  }
  if (data.state === "computing") {
    state.klineValuation = null; // 未就绪不缓存, 副图保持空线
    showValuationProgress(data);
    ensureValuationPoll();
    return;
  }
  // need_query(无缓存/有缺失) 或 error(上次失败, message 带原因) → 按钮入口
  state.klineValuation = null;
  stopValuationPoll();
  showValuationButton(data.state === "error" ? data.message : null);
}

let valuationRefreshTimer = null;

function hideValuationRefresh() {
  const btn = $("#valuation-refresh-btn");
  if (valuationRefreshTimer) {
    clearInterval(valuationRefreshTimer);
    valuationRefreshTimer = null;
  }
  btn.classList.add("hidden");
  btn.disabled = false;
  btn.textContent = "刷新历史估值数据";
}

function refreshValuationSeries() {
  // 手动刷新历史估值数据(2c): 清日粒度指纹 → 全行业整段重扫, 兜底 ann_date 不变的
  // 静默数值更正(纪元指纹不可观测)。重算按日粒度覆盖全部指数, 进度经锚指数 GET 轮询;
  // 点击直接开始(无确认弹窗), 进度与状态经按钮文案透出
  const btn = $("#valuation-refresh-btn");
  btn.disabled = true;
  btn.textContent = "重算排队中...";
  fetch("/api/valuation/refresh", { method: "POST" })
    .then(handleFetchError)
    .then((data) => {
      if (data.state !== "computing") {
        btn.disabled = false;
        btn.textContent = "刷新历史估值数据";
        return;
      }
      const anchor = data.anchor;
      valuationRefreshTimer = setInterval(() => {
        fetch(`/api/index/${encodeURIComponent(anchor)}/valuation`)
          .then(handleFetchError)
          .then((st) => {
            if (st.state === "computing") {
              btn.textContent = `重算中 ${Math.round(st.progress || 0)}%`;
              return;
            }
            clearInterval(valuationRefreshTimer);
            valuationRefreshTimer = null;
            btn.disabled = false;
            btn.textContent = st.state === "ready" ? "刷新历史估值数据" : `重算失败: ${st.message || "未知原因"}`;
          })
          .catch(() => {
            // 瞬时失败静默继续轮询(下个周期自愈)
          });
      }, 1200);
    })
    .catch((error) => {
      btn.disabled = false;
      btn.textContent = `刷新失败: ${error.message}`;
    });
}

function startValuationQuery() {
  if (!state.klineData || state.klineIsStock || !isValuationMode()) {
    return;
  }
  const indexCode = state.klineData.index_code;
  const btn = $("#kline-valuation-btn");
  btn.disabled = true;
  fetch(`/api/index/${encodeURIComponent(indexCode)}/valuation`, { method: "POST" })
    .then(handleFetchError)
    .then((data) => {
      btn.disabled = false;
      if (state.klineData && state.klineData.index_code === indexCode && isValuationMode()) {
        applyValuationStatus(data);
      }
    })
    .catch((error) => {
      btn.disabled = false;
      showValuationButton(error.message);
    });
}

function ensureValuationPoll() {
  if (state.klineValuationTimer) {
    return;
  }
  state.klineValuationTimer = setInterval(() => {
    if (!state.klineData || state.klineIsStock || !isValuationMode()) {
      stopValuationPoll();
      return;
    }
    const indexCode = state.klineData.index_code;
    fetch(`/api/index/${encodeURIComponent(indexCode)}/valuation`)
      .then(handleFetchError)
      .then((data) => {
        if (state.klineData && state.klineData.index_code === indexCode && isValuationMode()) {
          applyValuationStatus(data);
        }
      })
      .catch(() => {
        // 瞬时失败静默继续轮询(下个周期自愈)
      });
  }, 1200);
}

function stopValuationPoll() {
  if (state.klineValuationTimer) {
    clearInterval(state.klineValuationTimer);
    state.klineValuationTimer = null;
  }
}

function showValuationButton(errorMessage) {
  // 无缓存/失败时的入口按钮; errorMessage 非空时上方展示失败原因、按钮变"重试"
  const errEl = $("#kline-valuation-error");
  const btn = $("#kline-valuation-btn");
  if (errorMessage) {
    errEl.textContent = errorMessage;
    showElement(errEl);
  } else {
    errEl.textContent = "";
    hideElement(errEl);
  }
  btn.textContent = errorMessage ? "重试" : "查询估值";
  showElement(btn);
  showElement("#kline-valuation-overlay");
  positionKlineValuationOverlay(state.klineChart);
}

function showValuationProgress(data) {
  // 计算中: 文本区显示进度(任务在服务端后台, 关闭弹窗不中断)
  const errEl = $("#kline-valuation-error");
  const btn = $("#kline-valuation-btn");
  const pct = Math.round(data.progress || 0);
  errEl.textContent = `正在计算估值 ${pct}%（首次约需数分钟，可关闭窗口，后台会继续计算）`;
  showElement(errEl);
  hideElement(btn);
  showElement("#kline-valuation-overlay");
  positionKlineValuationOverlay(state.klineChart);
}

function hideValuationOverlay() {
  hideElement("#kline-valuation-overlay");
}

function backToQuery() {
  hideElement("#result-panel");
  $("#result-back-btn").classList.add("hidden");
  hideValuationRefresh();
  state.result = null;
  state.jobSnapshot = null;
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function bindSortableHeaders(selector, sortState, renderFunction) {
  $$(`${selector} th[data-sort]`).forEach((th) => {
    th.classList.add("sortable");
    th.addEventListener("click", () => {
      const key = th.dataset.sort;
      if (sortState.key === key) {
        sortState.dir = sortState.dir === "desc" ? "asc" : "desc";
      } else {
        sortState.key = key;
        sortState.dir = "desc";
      }
      renderFunction();
    });
  });
}

function updateSortArrows(selector, sortState) {
  $$(`${selector} th[data-sort]`).forEach((th) => {
    const arrow = th.querySelector(".sort-arrow");
    if (arrow) {
      arrow.remove();
    }
  });
  const current = document.querySelector(`${selector} th[data-sort="${sortState.key}"]`);
  if (current) {
    const arrow = document.createElement("span");
    arrow.className = "sort-arrow";
    arrow.textContent = sortState.dir === "desc" ? "↓" : "↑";
    current.appendChild(arrow);
  }
}

function sortRows(rows, sortState) {
  const key = sortState.key;
  const direction = sortState.dir === "asc" ? 1 : -1;
  rows.sort((a, b) => {
    let aValue = a[key];
    let bValue = b[key];
    if (key === "growth" || key === "profit_growth") {
      // 净利润同比列: 五级序(加大亏损<减少亏损<转亏<数值<扭亏), 类别文本映射为哨兵数值后参与比较
      aValue = growthSortValue(aValue);
      bValue = growthSortValue(bValue);
    }
    if (key === "roe" || key === "div") {
      // ROE/回报率列: 子表后端对无数据股票下发 null(主表为键缺失 undefined)——null 归一为
      // undefined 走恒置底分支, 否则 null 落入"按最大值"分支、降序时"—"会置顶
      if (aValue == null) {
        aValue = undefined;
      }
      if (bValue == null) {
        bValue = undefined;
      }
    }
    if (typeof aValue === "string" && typeof bValue === "string") {
      return aValue.localeCompare(bValue, "zh-CN") * direction;
    }
    // null(如 PE 列"亏损")按最大值参与升降序: 降序置顶、升序置底; undefined(无数据)恒置底
    if (aValue === null || bValue === null) {
      if (aValue === null && bValue === null) {
        return 0;
      }
      return aValue === null ? direction : -direction;
    }
    if (aValue === undefined || bValue === undefined) {
      if (aValue === undefined && bValue === undefined) {
        return 0;
      }
      return aValue === undefined ? 1 : -1;
    }
    return (Number(aValue) - Number(bValue)) * direction;
  });
}

function updateProgress(percent, phase, message, detailMessage) {
  $("#progress-bar").style.width = `${Math.max(0, Math.min(100, percent))}%`;
  $("#progress-percent").textContent = `${Math.round(percent)}%`;
  $("#progress-phase").textContent = phase || "";
  $("#progress-message").textContent = detailMessage || message || "";
}

function showError(message) {
  const panel = $("#error-panel");
  panel.textContent = message;
  showElement(panel);
}

function showElement(element) {
  resolveElement(element).classList.remove("hidden");
}

function updateModalScrollLock() {
  // 任一弹窗(成分股子表/K线)打开即锁定页面滚动, 防止滚轮穿透到下层主表
  const open = ["#sub-panel", "#kline-panel"].some(sel => !$(sel).classList.contains("hidden"));
  document.body.classList.toggle("modal-open", open);
}

function hideElement(element) {
  resolveElement(element).classList.add("hidden");
}

function resolveElement(element) {
  return typeof element === "string" ? $(element) : element;
}

function handleFetchError(response) {
  if (!response.ok) {
    return response.json().then((data) => {
      throw new Error(data.detail || `请求失败: ${response.status}`);
    }).catch((error) => {
      if (error instanceof Error) {
        throw error;
      }
      throw new Error(`请求失败: ${response.status}`);
    });
  }
  return response.json();
}

function formatPct(value) {
  if (value == null || Number.isNaN(Number(value))) {
    return "—";
  }
  const number = Number(value);
  return `${number > 0 ? "+" : ""}${number.toFixed(2)}%`;
}

function formatMetric(value, nullLabel) {
  // 键缺失(undefined) = 无数据/降级(静态版区间榜未计算); null = 行业股东值合计<=0(PE 亏损 / PB 资不抵债)
  if (value === null) {
    return nullLabel;
  }
  if (value === undefined || Number.isNaN(Number(value))) {
    return "—";
  }
  return Number(value).toFixed(2);
}

function formatRoe(value) {
  // ROE: 正数两位小数%不带+号、不着色 | "亏损"(负值) | "—"(键缺失=无数据/降级); 无 null 语义(分母恒>0)。
  // 显示为"亏损"后排序仍用原始负值(sortRows 普通数值分支), 亏损行业自然置底
  if (value === undefined || value === null || Number.isNaN(Number(value))) {
    return "—";
  }
  const number = Number(value);
  if (number < 0) {
    return "亏损";
  }
  return `${number.toFixed(2)}%`;
}

function formatDividend(value) {
  // 回报率(当前为股息率分量): 两位小数%不带+号不着色 | "—"(键缺失=无数据/降级); 无 null 语义(无负值、无亏损类别)。
  // 值 0.00% 是事实(齐备零分红), 与 "—"(未知) 严格区分(排序按数值, "—"经 sortRows 恒置底)
  if (value === undefined || value === null || Number.isNaN(Number(value))) {
    return "—";
  }
  return `${Number(value).toFixed(2)}%`;
}

function formatGrowth(value) {
  // 净利润同比: 数值分档显示(≥100% 用 +x.xx倍、否则带符号两位小数%) | 类别文本 | "—"(键缺失=无数据/降级);
  // 排序仍按真实数值(growthSortValue), 此处仅显示格式
  if (value === "加大亏损" || value === "减少亏损" || value === "转亏" || value === "扭亏") {
    return value;
  }
  if (value == null || Number.isNaN(Number(value))) {
    return "—";
  }
  const number = Number(value);
  if (number >= 100) {
    return `+${(number / 100).toFixed(2)}倍`;
  }
  return `${number > 0 ? "+" : ""}${number.toFixed(2)}%`;
}

function growthSortValue(value) {
  // 五级排序位(低→高): 加大亏损 < 减少亏损 < 转亏 < 数值[−100,∞) < 扭亏; 哨兵取远离数值域的量级,
  // 数值恒 >= −100(%); 无数据恒置底——null(子表后端对无数据股票下发 null)与 undefined
  // 一并归一为 undefined, 走 sortRows 既有恒置底分支(否则 null 会落入"按最大值"分支, 降序置顶)
  if (value == null) {
    return undefined;
  }
  if (value === "加大亏损") {
    return -3e12;
  }
  if (value === "减少亏损") {
    return -2e12;
  }
  if (value === "转亏") {
    return -1e12;
  }
  if (value === "扭亏") {
    return 1e12;
  }
  return value;
}

function formatPrice(value) {
  if (value == null || Number.isNaN(Number(value))) {
    return "—";
  }
  return Number(value).toFixed(2);
}

function formatCircMv(value) {
  // 自由流通市值单位万元（= circ_mv × free_share/float_share），转亿元展示
  if (value == null || Number.isNaN(Number(value))) {
    return "—";
  }
  return `${(Number(value) / 1e4).toFixed(2)}亿`;
}

function formatAmountColumn(value) {
  // daily 的 amount 单位千元：转万元后按 <1万数字 / <1亿用万 / ≥1亿用亿 显示
  if (value == null || Number.isNaN(Number(value))) {
    return "—";
  }
  return formatAxisMax(Number(value) / 10);
}

function formatNumber(value) {
  if (value == null || Number.isNaN(Number(value))) {
    return "—";
  }
  return Number(value).toFixed(2);
}

function formatAmount(value) {
  if (value == null || Number.isNaN(Number(value))) {
    return "—";
  }
  return `${(Number(value) / 10000).toFixed(2)} 亿元`;
}

function formatAxisMax(value) {
  // 输入为 sw_daily 的 amount(万元) / vol(万股)：≥1万 显示万，≥1亿 显示亿，不足 1万 显示原数字
  if (value == null || Number.isNaN(Number(value))) {
    return "—";
  }
  const number = Number(value);
  if (number >= 1e4) {
    return `${(number / 1e4).toFixed(2)}亿`;
  }
  if (number >= 1) {
    return `${number.toFixed(2)}万`;
  }
  return String(Math.round(number * 1e4));
}

function formatVolume(value) {
  if (value == null || Number.isNaN(Number(value))) {
    return "—";
  }
  return `${Number(value).toFixed(2)} 万股`;
}

function pctClass(value) {
  if (value == null || Number.isNaN(Number(value))) {
    return "zero";
  }
  if (Number(value) > 0) {
    return "up";
  }
  if (Number(value) < 0) {
    return "down";
  }
  return "zero";
}
// 净利润同比着色: 仅数值走红涨绿跌(同涨幅列), 类别文本("扭亏"/"转亏"/"加大亏损"/"减少亏损")与
// 无数据不着色——字符串经 pctClass 数值化为 NaN 自然落入 zero 中性类
function growthClass(value) {
  return pctClass(value);
}

function formatDateText(value) {
  if (!value) {
    return "";
  }
  const text = String(value);
  return `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}`;
}

function elapsedText(job) {
  if (!job || !job.started_at || !job.finished_at) {
    return "";
  }
  const seconds = (new Date(job.finished_at) - new Date(job.started_at)) / 1000;
  return seconds >= 1 ? `耗时 ${seconds.toFixed(1)}s` : "";
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}
