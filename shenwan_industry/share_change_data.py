"""
股本台阶数据层与回购注销金额计算 (ShareChangeHistory + compute_buyback_amount)

- 台阶法(实测见 docs/financial_indicators.md 第 7.6 节): **总股本逐日 diff 找负台阶 = 回购注销**。
  Tushare 无回购注销专用接口(repurchase 仅覆盖回购买入、不分注销/库存股), 股本登记数据是
  注销的唯一权威事实源——只统计负台阶(注销), 正台阶(送转/增发/转债转股/激励行权)只识别不
  归因、不干扰负台阶(实测美的 2024~2026: 首尾净变化 +5.9 亿股完全掩盖 -1.77 亿注销, 逐台阶
  是唯一正确姿势); 回购进库存股不减股本 → 本口径天然只算"已注销"(真回报股东), 回购未注销
  的库存不计入
- 持久缓存: data/share_change_events.json = 最新一份全市场总股本快照 + 台阶事件列表。
  快照/事件来自 daily_basic 按 trade_date 全市场拉取——**经 provider.daily_basic_rows
  三级查找(内存 → SQLite data/market.db → 网络)与市值拉取共享同一份行数据**, 两子系统
  零重复请求、历史交易日零网络; 每个交易日与前一日快照 diff, 只落盘变化行(全市场日均有
  变化的股票约几百只, 18 个月事件数万条、文件几 MB)。增量 = (snapshot_date, today]
  逐交易日补拉链式 diff; 首刷回填 RETENTION_DAYS 窗口内全部交易日(约 370 个请求,
  3 次/秒档约 2 分钟, 一次性)。**取不到数据的交易日跳过**(当日未收盘出数/数据源缺日: 基准
  快照与快照日均不推进, 下次运行重试); 快照为空的坏缓存(旧版在交易日开盘前刷新被清空的
  遗留状态)载入后自动全量重建, 见 ShareChangeHistory.ensure_refresh
- 事件结构: {ts_code: [{"d": 交易日, "p": 前股本, "n": 新股本(万股), "x": 当日收盘(元)}]}
  (按日期升序)。x 缺失(数据行 NaN)的事件保留但金额计零(防御, 实测未见)
- 注销金额(TTM 窗口口径, 供"TTM估算股息+注销率"[est_bb]与"静态股息+注销率"[static_bb]
  两个合并口径——**共用同一份金额**, static_bb 的注销窗口未对齐静态口径的锚财年是有意取舍,
  见 docs/financial_indicators.md 第 7.7 节):
  * **窗口与 TTM 净利润严格一致**(market_data.get_ts_code_to_ttm_window): 标准式 =
    (去年同季期末, 最新报告期期末], 逐股 PIT(含业绩快报提前)、长度恒 12 个月、随报告期披露
    整体右移——期内新注销最迟约 4 个月后随窗口右移计入, 与 TTM 利润"披露后才进"同一逻辑;
    次新股(4/k 年化兜底)左端不限(= 上市以来, 注销金额≈0 可忽略)
  * 金额 = Σ(负台阶量 × 台阶日收盘), 单位万元(万股×元); 价格口径实测误差: 台阶日收盘
    茅台 -6.9% / 回购期 VWAP +2.8%(台阶日收盘偏低是"注销登记日常处回购期末"的随机时点
    效应, 全市场批量取台阶日收盘零额外请求, 单股精确核对用 share_change_cache --check)
  * **对称对冲剔除**(HEDGE_WINDOW_DAYS / HEDGE_REL_TOL, 2026-08-30 定稿): -X 后 90 自然日内出现
    +X(相对差 ≤2%)视为数据源口径跳变/过户回补噪声成对剔除(实测美的 20260612 -109.6 万股 /
    20260622 +109.6 万股等四例); 小负台阶(激励股折扣价回购注销,
    市价高估约 3 倍)统一按市价估算、金额占比实测 ~3%, 文档注明不单独修正
  * 合成语义见 industry_ranking.daily_dividend_yield: 股息分子 + 注销金额同分母相除; 基础口径
    (est/static)缺失的股票不产出对应合并口径(unknown≠zero, 与股息率三态一致); 无 TTM 窗口
    (无财报)的股票注销分量按 0 计(合并口径 = 基础口径本身, 是数值)
"""

from __future__ import annotations

import json
import logging
import math
import threading
from datetime import datetime, timedelta
from pathlib import Path

import pandas as pd

logger = logging.getLogger("shenwan_industry.share_change_data")

# 持久缓存文件(与 dividend_history.json 同目录同约定: 结构稳定、随仓库提交)
CACHE_PATH = Path(__file__).resolve().parent / "data" / "share_change_events.json"
CACHE_VERSION = 1
# 快照/事件保留下限(自然日): TTM 窗口左端最早 = D-16 个月(披露滞后最多 4 个月 + 12 个月窗口),
# 18.5 个月留裕量; 更早事件(超长停披股的标准式窗口)被裁、该股按窗口内可得事件计算
RETENTION_DAYS = 560
# 典型 TTM 窗口左端距查询日的天数(披露滞后最多 4 个月 + 12 个月窗口 = 16 个月): 历史回看覆盖
# 告警用它估算"窗口左端最早常态"; RETENTION_DAYS 在其外多留的 (RETENTION_DAYS - 本值) 天即
# 典型窗口完整的最大回看深度
TTM_WINDOW_LOOKBACK_DAYS = 490
# 对称对冲窗口(自然日)与相对容差: -X 后该窗口内出现 +X(相对差 ≤ 容差)即视为数据源口径
# 跳变/过户回补成对剔除——实测四例全覆盖: 美的 20260612/-109.63 ↔ 0622/+109.63(同日级)；
# 百济神州 20250807/-11,060.4 ↔ 0915/+11,142.1(39 天, 差 0.74%)、20251107/-10,242.3 ↔
# 1205/+10,242.3(28 天, 精确, 两笔合计虚增 546 亿、repurchase 零公告)；九号 20260420/
# -65,039.1 ↔ 0612/+65,811.8(53 天, 回补混入其他增股差 1.19%)。真注销(-X)与同量增发
# (+X±2%)在 90 天内巧合的概率极低(激励行权量与注销量普遍差一个量级), 误伤可忽略
HEDGE_WINDOW_DAYS = 90
HEDGE_REL_TOL = 2e-2
# 单笔注销量/台阶前股本上限(2026-08-30 定稿 6%): **仅兜底"无价格证据"的台阶**——repurchase
# 交叉验证优先(见下), vol 匹配且隐含均价正常的台阶豁免本守卫(实测科捷智能 7.1%/1.5 亿与
# 西山科技 6.3%/1.97 亿 vol 匹配、均价在市价区间=正常回购, 小市值大比例回购真实存在);
# 无匹配(分批注销/月度累计/公告窗口外)的大占比台阶无价格旁证, >6% 剔除——已知命中: 九号
# 两笔 90% 与百济两笔 7.2%/6.6%(数据脏跳变, 对冲 90 天为第一道防线、守卫双保险)
MAX_CANCEL_RATIO = 0.06
# repurchase 交叉验证(2026-08-30 定稿): 完成公告 vol 与台阶量精确匹配(±REP_MATCH_TOL,
# 公告日 ∈ [台阶日-400 天, 台阶日+7 天])时, **隐含均价 = amount/vol 是真实回购价格**:
# * 均价 ≤ REP_ZERO_PRICE(0.1 元/股) = **对赌/激励类 0/1 元注销**(公司没花钱: 交易对方按
#   业绩承诺被名义对价回购注销、或激励股未达标 0 元收回)→ 剔除, 与占比无关——实测天山生物
#   23.4%/amount=0、创新新材 8.6%/1 元、富乐德 8.3%/0、润泽科技 5.06%/42 亿/1 元、宝鼎
#   科技 5.03%/1 元, 以及建发/中铁/中软等国企激励股 0 元注销 160 笔;
# * 均价在 [台阶日收盘×REP_PRICE_BAND_LO, ×REP_PRICE_BAND_HI] = **正常市价回购** → 金额
#   直接用公告 amount(比台阶日收盘更准: 茅台精确 30.0 亿 vs 市价口径 27.9 亿; ST能特 5.0
#   亿 vs 6.3 亿)且**豁免数量级守卫**; 带外的价格视为 amount 字段异常, 回退市价+守卫路径
# * vol 不匹配(九安 2024 轮 2,922.6 万股分两批注销、美的月度累计口径)→ 不受影响, 走
#   市价+守卫; 回购公告缓存未就绪时整体跳过交叉验证(增强而非前置, 不降级 est_bb/static_bb)
REP_MATCH_TOL = 2e-2
REP_ZERO_PRICE = 0.1  # 隐含均价(元/股)低于此值判定对赌/激励类(0/1 元注销的均价 ~0.000x)
REP_PRICE_BAND_LO = 0.1  # 正常回购价格带下限(×台阶日收盘)
REP_PRICE_BAND_HI = 3.0  # 正常回购价格带上限(×台阶日收盘; 实测带内: 蓝丰 0.51/茅台 1.07/科捷 0.68)


class ShareChangeHistory:
    """全市场总股本台阶事件持久缓存: 文件加载 + 首刷/增量刷新 + 每股事件读取

    进程内单实例(经 MarketDataProvider.share_change_history 惰性创建); ensure_refresh 幂等,
    内部加锁防重入(预热线程与主线程并发调用时只刷一次)。失败/取消向上抛且不落盘、内存不变
    (新增事件/快照日/快照/首刷起点整段取数成功后才替换), 同进程重跑同窗口幂等
    """

    def __init__(self, provider) -> None:
        self._provider = provider  # MarketDataProvider: 用其 pro/节流器/交易日历
        self._lock = threading.Lock()
        self._loaded = False
        self._events: dict[str, list[dict]] = {}  # ts_code -> [{d,p,n,x}](升序)
        self.snapshot_date: str | None = None  # 快照对应的交易日 YYYYMMDD
        self._snapshot: dict[str, float] = {}  # ts_code -> 总股本(万股)
        self._backfill_start: str | None = None  # 事件覆盖起点(首刷窗口首个交易日, 事件表实际覆盖下界)

    # ---------- 文件与拉取 ----------

    def _load(self) -> None:
        if self._loaded:
            return
        if CACHE_PATH.exists():
            try:
                raw = json.loads(CACHE_PATH.read_text(encoding="utf-8"))
                if int(raw.get("version", 0)) == CACHE_VERSION:
                    self._events = raw.get("events", {})
                    self.snapshot_date = raw.get("snapshot_date")
                    self._snapshot = raw.get("snapshot", {})
                    self._backfill_start = raw.get("backfill_start")
                else:
                    logger.warning(
                        f"股本台阶缓存版本不匹配(文件 v{raw.get('version')} != v{CACHE_VERSION}), 全量重建"
                    )
            except Exception as err:  # noqa: BLE001 - 缓存损坏视为无缓存重建
                logger.warning(f"股本台阶缓存文件损坏, 将全量重建: {err!r}")
        self._loaded = True

    def _save(self) -> None:
        CACHE_PATH.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "version": CACHE_VERSION,
            "snapshot_date": self.snapshot_date,
            "backfill_start": self._backfill_start,
            "snapshot": self._snapshot,
            "events": self._events,
        }
        CACHE_PATH.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")

    def _fetch_day_with_close(self, day_str: str) -> tuple[dict[str, float], dict[str, float | None]]:
        """首刷/增量共用的当日快照(总股本 + 收盘价; 收盘供事件定价, NaN 记 None)

        经 provider.daily_basic_rows 取全市场原始行(内存 → SQLite data/market.db → 网络
        三级查找), 与市值拉取共享同一份数据零重复请求; 空结果(未出数/节假日)返回空 dict,
        由 ensure_refresh 跳过该日
        """
        day_dt = datetime.strptime(day_str, "%Y%m%d")
        rows = self._provider.daily_basic_rows(day_dt)
        shares: dict[str, float] = {}
        closes: dict[str, float | None] = {}
        for ts_code, r in rows.items():
            total_share = r.get("total_share")
            if total_share is not None and total_share > 0:
                shares[ts_code] = total_share
            closes[ts_code] = r.get("close")
        return shares, closes

    def ensure_refresh(self, cancel_check=None) -> str:
        """确保台阶事件覆盖到今天, 幂等加锁: 首刷(回填 RETENTION_DAYS) / 增量(逐交易日链式 diff)

        - **首刷**(无缓存/快照日缺失/快照为空): 回填 [today-RETENTION_DAYS, today] 全部交易日,
          链式 diff 前一日快照落事件, 最后一个**取到数据**的日子入快照(供后续增量衔接)
        - **增量**: (snapshot_date, today] 逐交易日 diff; 逐日链式保证跳过中间任何天数都不断链
        - **空结果日跳过(2026-12-14 修)**: 某交易日 daily_basic 无行(当日未收盘出数/数据源缺日)
          时**基准快照保持为上一个有数据的日子、快照日不推进**, 下次运行重试同一天。旧实现让空
          结果覆盖基准快照并把快照日推进到当天: 当日行情发布后再来判"已最新"不再 diff, 恢复后
          首个有数据日又只用于重建基准——交易日当天开盘前跑一次查询即丢两日事件(实测
          20260831~0901 两日零事件、已提交缓存的快照即为空)
        - **坏快照自愈**: 载入的缓存若"快照日非空但快照为空"(上述旧缺陷的遗留状态), 按无缓存
          全量重建——顺带补回保留窗口内丢失的事件
        - **整段成功才改内存状态**(2026-12-14 修): 新事件先攒在局部变量, 全部交易日取完才并入
          _events 并替换快照日/快照/首刷起点。旧实现边取边往 _events 追加, 中途失败/取消(如
          Web 取消任务)留下半截事件, 同进程重跑同窗口再追加一遍——重复事件使负台阶金额翻倍并随
          下次成功落盘
        返回动作说明; 失败向上抛(由调用方降级), 不落盘、内存不变; 窗口内没有任何取到
        数据的日子(如增量只剩今天且未出数)同样不落盘
        """
        with self._lock:
            self._load()
            if self.snapshot_date and not self._snapshot:
                logger.warning(
                    f"台阶缓存快照为空(快照日 {self.snapshot_date}; 旧版在当日行情未发布时刷新被清空), "
                    "按无缓存全量重建以修复事件链"
                )
                self.reset_for_full_rebuild()
            today_str = datetime.now().strftime("%Y%m%d")
            if self.snapshot_date and self.snapshot_date >= today_str:
                return "up-to-date"
            if self.snapshot_date:
                start_str = self.snapshot_date
                base_snapshot = dict(self._snapshot)
                action = "incremental"
            else:
                start_str = (datetime.now() - timedelta(days=RETENTION_DAYS)).strftime("%Y%m%d")
                base_snapshot = {}
                action = "full-backfill"
            days = self._provider.get_trading_days(start_str, today_str)
            if action == "incremental":
                # 增量从快照日**之后**的交易日开始(快照日本身已 diff 过, 重跑防重复事件)
                days = [d for d in days if d > self.snapshot_date]
            if not days:
                return "up-to-date"
            new_events = 0
            first_data_day: str | None = None  # 窗口内首个取到数据的交易日: 全量回填时记为首刷起点
            last_data_day: str | None = None  # 最后一个取到数据的交易日: 快照日只推进到它
            skipped: list[str] = []  # 取不到数据的交易日(当日未出数/数据源缺日)
            pending: dict[str, list[dict]] = {}  # 本次新增事件: 整段成功后才并入 _events
            for day in days:
                if cancel_check is not None:
                    cancel_check()
                shares, closes = self._fetch_day_with_close(day)
                if not shares:
                    # 空结果绝不覆盖基准快照: 否则当日与其后首个有数据日的 diff 都会丢
                    skipped.append(day)
                    continue
                if base_snapshot:
                    for ts_code, new_share in shares.items():
                        prev = base_snapshot.get(ts_code)
                        if prev is not None and prev != new_share:
                            pending.setdefault(ts_code, []).append(
                                {
                                    "d": day,
                                    "p": prev,
                                    "n": new_share,
                                    "x": closes.get(ts_code),
                                }
                            )
                            new_events += 1
                # 基准快照为空(全量回填的首个有数据日)时只建基准、无前日可 diff
                if first_data_day is None:
                    first_data_day = day
                base_snapshot = shares
                last_data_day = day
            if last_data_day is None:
                # 窗口内没有任何取到数据的日子(增量只剩今天且行情未出数等): 不落盘、快照日不推进
                return f"no-data(跳过{len(skipped)}个未出数交易日)"
            # 整段成功后才改内存状态(事件/首刷起点/快照日/快照): 直接往 _events 追加的话, 中途
            # 失败/取消会留下半截事件, 同进程重跑同窗口时再追加一遍——重复事件使负台阶金额翻倍
            # 并随下次成功落盘(2026-12-14 修)
            for ts_code, evs in pending.items():
                self._events.setdefault(ts_code, []).extend(evs)
            if action == "full-backfill":
                self._backfill_start = first_data_day
            # 裁剪过期事件(保留窗口外的老事件无收益, 控制体积)
            floor = (datetime.now() - timedelta(days=RETENTION_DAYS)).strftime("%Y%m%d")
            removed = 0
            emptied: list[str] = []
            for ts_code, evs in self._events.items():
                keep = [e for e in evs if e["d"] >= floor]
                removed += len(evs) - len(keep)
                if keep:
                    self._events[ts_code] = keep
                else:
                    emptied.append(ts_code)
            for ts_code in emptied:
                # 窗口内已无事件的股票不留空列表: 否则"有事件股票"统计虚高(2026-12-14 实测旧缓存 159 只空壳)
                del self._events[ts_code]
            self.snapshot_date = last_data_day
            self._snapshot = base_snapshot
            self._save()
            note = f", 跳过未出数日 {len(skipped)} 个" if skipped else ""
            return (
                f"{action} {days[0]}~{last_data_day} 共{len(days) - len(skipped)}个交易日 "
                f"新增事件{new_events}条 裁剪过期{removed}条{note}"
            )

    def reset_for_full_rebuild(self) -> None:
        """丢弃内存中的快照/事件/首刷起点, 下次 ensure_refresh 按无缓存全量重建

        先 _load() 再清: 不先加载的话 ensure_refresh 开头的 _load 会把文件状态读回来, 使重置
        失效(旧版 share_change_cache --full 即因此不生效, 实际仍走增量)。**必须连事件一起清**:
        全量回填会从头逐日 diff, 旧事件不清会被原样保留并与新 diff 出的事件重复计入
        """
        self._load()
        self._events = {}
        self._snapshot = {}
        self.snapshot_date = None
        self._backfill_start = None

    # ---------- 读取 ----------

    @property
    def coverage_start(self) -> str | None:
        """事件表实际覆盖的最早日期(None=未首刷)——供历史回看边界告警

        取首刷起点与滚动裁剪下限(今天-RETENTION_DAYS)的**较晚者**: ensure_refresh 每次刷新都把
        早于下限的事件裁掉, 但 _backfill_start 停在首刷当天不再变——只看首刷起点会把早已裁掉的
        日子当成已覆盖, 缓存越老告警越晚(2026-12-14 实测: 首刷 20250217 vs 实际最早事件
        20250603, 20260622~20261005 的查询日窗口被裁却不告警)
        """
        self._load()
        if self._backfill_start is None:
            return None
        floor = (datetime.now() - timedelta(days=RETENTION_DAYS)).strftime("%Y%m%d")
        return max(self._backfill_start, floor)

    def is_ready(self) -> bool:
        """缓存是否已完成至少一次成功刷新(snapshot_date 非空)

        空缓存(未首刷)与"窗口内无台阶事件"严格区分: 未就绪时 compute_buyback_amount 直接
        抛错走 est_bb/static_bb 两口径降级(前端"—"), 绝不把"没数据"当"注销为零"——与股息率三态的
        unknown≠zero 哲学一致
        """
        self._load()
        return self.snapshot_date is not None

    def events(self, ts_code: str) -> list[dict]:
        """读取单股台阶事件列表(升序; 未加载时惰性加载)"""
        self._load()
        return self._events.get(ts_code, [])

    def codes(self) -> list[str]:
        """有台阶事件的全部股票代码"""
        self._load()
        return sorted(self._events)

    def summary(self) -> dict:
        """缓存体检统计(供 share_change_cache.py CLI)"""
        self._load()
        total = sum(len(v) for v in self._events.values())
        negative = sum(1 for v in self._events.values() for e in v if e["p"] > e["n"])
        years: dict[str, int] = {}
        for v in self._events.values():
            for e in v:
                y = e["d"][:4]
                years[y] = years.get(y, 0) + 1
        return {
            "stocks_with_events": len(self._events),
            "events_total": total,
            "events_negative": negative,
            "events_by_year": dict(sorted(years.items())),
            "snapshot_date": self.snapshot_date,
            "snapshot_stocks": len(self._snapshot),
            "backfill_start": self._backfill_start,
        }


class RepurchaseHistory:
    """全市场回购公告持久缓存(按日历月全市场拉取): 供注销台阶的 vol 交叉验证

    repurchase 接口不支持按 ts_code 过滤, 按月拉全市场(单月 200~700 行单页即回)本地筛;
    只保留 proc ∈ {完成, 实施}(vol 有值的阶段, 预案行 vol 恒空不参与匹配), 记录
    {ann, end, proc, vol, amount}。首刷回填 24 个月(约 24 请求, 回购期可早于注销一年
    以上——实测九安 2024-07 完成/2025-03 注销、时代电气疑为 2023 年回购的注销); 增量 =
    未拉过的月份 + **当月总是重拉**(月内公告随时新增, 重拉幂等去重)。进程内单实例经
    MarketDataProvider.repurchase_history 惰性创建, ensure_refresh 幂等加锁; 失败向上抛
    且不落盘。**交叉验证是增强而非前置**: 缓存未就绪时 compute_buyback_amount 跳过验证
    (不剔除, 维持台阶口径), 不降级 est_bb/static_bb
    """

    CACHE_PATH = Path(__file__).resolve().parent / "data" / "repurchase_records.json"
    CACHE_VERSION = 1
    RETENTION_DAYS = 730  # 公告保留 24 个月(anna_date 裁剪), 覆盖"早回购晚注销"的匹配窗口
    KEEP_PROCS = ("完成", "实施")

    def __init__(self, provider) -> None:
        self._provider = provider
        self._lock = threading.Lock()
        self._loaded = False
        self._records: dict[str, list[dict]] = {}  # ts_code -> [{ann,end,proc,vol,amount}]
        self._months_done: list[str] = []  # 已拉取的日历月 YYYYMM(含当月重拉)

    def _load(self) -> None:
        if self._loaded:
            return
        if self.CACHE_PATH.exists():
            try:
                raw = json.loads(self.CACHE_PATH.read_text(encoding="utf-8"))
                if int(raw.get("version", 0)) == self.CACHE_VERSION:
                    self._records = raw.get("records", {})
                    self._months_done = list(raw.get("months_done", []))
                else:
                    logger.warning(
                        f"回购公告缓存版本不匹配(文件 v{raw.get('version')} != v{self.CACHE_VERSION}), 全量重建"
                    )
            except Exception as err:  # noqa: BLE001 - 缓存损坏视为无缓存重建
                logger.warning(f"回购公告缓存文件损坏, 将全量重建: {err!r}")
        self._loaded = True

    def _save(self) -> None:
        self.CACHE_PATH.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "version": self.CACHE_VERSION,
            "months_done": sorted(self._months_done),
            "records": self._records,
        }
        self.CACHE_PATH.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")

    def _fetch_month(self, month: str) -> None:
        """拉取单月全市场回购公告并合并去重(单页 2000 上限内, 不分页防御极端披露月)"""
        self._provider._acquire_rate_slot("repurchase")
        df = self._provider.pro.repurchase(
            start_date=f"{month}01",
            end_date=f"{month}31",
            fields="ts_code,ann_date,end_date,proc,vol,amount",
        )
        if df is not None and not df.empty:
            for r in df.itertuples(index=False):
                proc = str(getattr(r, "proc", "") or "")
                if proc not in self.KEEP_PROCS:
                    continue
                vol = getattr(r, "vol", None)
                amount = getattr(r, "amount", None)
                rec = {
                    "ann": str(getattr(r, "ann_date", "") or ""),
                    "end": str(getattr(r, "end_date", "") or "") or None,
                    "proc": proc,
                    "vol": None if vol is None or pd.isna(vol) else float(vol),
                    "amount": None if amount is None or pd.isna(amount) else float(amount),
                }
                bucket = self._records.setdefault(str(r.ts_code), [])
                if rec not in bucket:
                    bucket.append(rec)
        if month not in self._months_done:
            self._months_done.append(month)

    def ensure_refresh(self, cancel_check=None) -> str:
        """确保公告覆盖到当前月, 幂等加锁: 首刷回填 24 个月 / 增量补未拉月份 + 当月重拉"""
        with self._lock:
            self._load()
            today = datetime.now()
            cur_month = today.strftime("%Y%m")
            start = (today - timedelta(days=self.RETENTION_DAYS)).strftime("%Y%m")
            months: list[str] = []
            y, m = int(start[:4]), int(start[4:])
            while f"{y:04d}{m:02d}" <= cur_month:
                months.append(f"{y:04d}{m:02d}")
                m += 1
                if m > 12:
                    y, m = y + 1, 1
            todo = [x for x in months if x not in self._months_done]
            if cur_month not in todo and cur_month not in self._months_done:
                todo.append(cur_month)
            # 当月总是重拉(月内公告随时新增); 已拉过的历史月不重拉
            todo.append(cur_month)
            todo = list(dict.fromkeys(todo))
            for month in todo:
                if cancel_check is not None:
                    cancel_check()
                self._fetch_month(month)
            # 裁剪过期公告(按 ann_date)
            floor = (today - timedelta(days=self.RETENTION_DAYS)).strftime("%Y%m%d")
            removed = 0
            for ts_code, recs in self._records.items():
                keep = [r for r in recs if not (r["ann"] and r["ann"] < floor)]
                removed += len(recs) - len(keep)
                self._records[ts_code] = keep
            self._save()
            return f"{len(todo)}个月重拉 新增月份{len([x for x in todo if x != cur_month])} 裁剪过期{removed}条"

    def is_ready(self) -> bool:
        self._load()
        return bool(self._months_done)

    def records(self, ts_code: str) -> list[dict]:
        self._load()
        return self._records.get(ts_code, [])

    def summary(self) -> dict:
        self._load()
        return {
            "stocks": len(self._records),
            "records_total": sum(len(v) for v in self._records.values()),
            "months_done": len(self._months_done),
            "earliest_month": min(self._months_done) if self._months_done else None,
        }


def _match_buyback(records: list[dict] | None, delta_wan: float, step_date: str) -> dict | None:
    """在回购公告中找与台阶量精确匹配(±REP_MATCH_TOL)的记录(价格判定由调用方负责)

    匹配条件: proc 完成/实施(缓存已过滤)、vol 与台阶量相对差 ≤ 容差、公告日 ∈
    [台阶日-400 天, 台阶日+7 天](公告可晚于股本登记日 1~2 天; 回购完成到注销的合理时滞,
    九安实测 8 个月、时代电气疑为 16 个月)。多条命中取公告日最新; 无匹配返回 None
    (分批注销/月度累计口径不匹配单台阶 → None, 走市价+守卫路径)
    """
    if not records:
        return None
    target = delta_wan * 1e4
    best: dict | None = None
    for rec in records:
        vol = rec.get("vol")
        if not vol or vol <= 0:
            continue
        if abs(vol - target) / target > REP_MATCH_TOL:
            continue
        ann = rec.get("ann") or ""
        if ann and not (_shift_date(step_date, -400) <= ann <= _shift_date(step_date, 7)):
            continue
        if best is None or ann > (best.get("ann") or ""):
            best = rec
    return best


def _shift_date(day: str, days: int) -> str:
    return (datetime.strptime(day, "%Y%m%d") + timedelta(days=days)).strftime("%Y%m%d")


# ---------- 注销金额计算(纯函数部分, 便于独立验证) ----------


def _hedge_filter(events: list[dict]) -> list[dict]:
    """对称对冲剔除: 升序事件里 -X 注销后 HEDGE_WINDOW_DAYS 日内出现 +X(相对差 < 容差)的
    过户回补对成对剔除; 返回剩余事件(保持原序)"""
    used = [False] * len(events)
    for i, ev in enumerate(events):
        delta_i = ev["p"] - ev["n"]  # 正 = 注销(股本减少)
        if delta_i <= 0 or used[i]:
            continue
        try:
            d_i = datetime.strptime(ev["d"], "%Y%m%d")
        except ValueError:
            continue
        for j in range(i + 1, len(events)):
            if used[j]:
                continue
            try:
                gap = (datetime.strptime(events[j]["d"], "%Y%m%d") - d_i).days
            except ValueError:
                continue
            if gap > HEDGE_WINDOW_DAYS:
                break
            delta_j = events[j]["p"] - events[j]["n"]  # 负 = 增股
            if delta_j < 0 and abs(delta_j + delta_i) <= max(1e-4, HEDGE_REL_TOL * delta_i):
                used[i] = used[j] = True
                break
    return [ev for idx, ev in enumerate(events) if not used[idx]]


def _negative_amount_wan(
    events: list[dict], start_excl: str, end_incl: str, buyback_records: list[dict] | None = None
) -> tuple[float, int, int, int, int]:
    """窗口 (start_excl, end_incl] 内负台阶的注销金额(万元)、计入笔数、守卫剔除数、
    对赌剔除数、公告金额笔数——**价格证据 > 对冲启发式 > 数量级守卫** 三层决策

    start_excl 为空串 = 左端不限(次新股年化兜底, = 上市以来); YYYYMMDD 字典序即日期序。
    三遍式(升序事件):
    1. **匹配分类**: 负台阶与完成公告 vol 精确匹配(±REP_MATCH_TOL) → ①隐含均价 ≤
       REP_ZERO_PRICE = 对赌/激励 0/1 元注销 → 剔除(与占比无关); ②均价 ∈ [close×带] =
       正常市价回购 → **铁证: 不参与对冲、豁免数量级守卫、金额直接用公告 amount**(真实
       回购成本比台阶日收盘准——实测对冲启发式曾误杀此列: 蓝丰生化 20250919 真注销
       1,971.63 万股后 20251208 增发 2,003 万股, 量差 1.59% 落进对冲容差; 价格证据优先后
       不再误伤); ③带外价格 = amount 字段可疑, 视同无匹配
    2. **对称对冲(仅无价格证据的负台阶)**: -X 后 90 自然日内出现 +X(相对差 ≤2%)视为数据
       口径跳变/回补噪声成对剔除(实测百济两笔 546 亿/九号 53 天回补/美的 ±109.63)
    3. **计入**: 对冲幸存的负台阶中占比 > MAX_CANCEL_RATIO(6%)剔除(脏跳变兜底), 其余
       按 Δ×台阶日收盘计; 窗口过滤与收盘缺失防御同旧版
    """
    evs = sorted(events, key=lambda e: e["d"])
    n = len(evs)
    used = [False] * n
    # 第一遍: 匹配分类(vam=0/1 元注销剔除, bb=公告金额铁证)
    verdict: dict[int, str] = {}
    matched_amt_wan: dict[int, float] = {}
    for i, ev in enumerate(evs):
        delta_wan = ev["p"] - ev["n"]
        if delta_wan <= 0:
            continue
        close = ev.get("x")
        if close is None or not math.isfinite(close) or close <= 0:
            close = None
        if buyback_records is None:
            continue
        matched = _match_buyback(buyback_records, delta_wan, ev["d"])
        if matched is None:
            continue
        vol, amt = matched["vol"], matched.get("amount") or 0.0
        price = amt / vol if vol else 0.0
        if price <= REP_ZERO_PRICE:
            verdict[i] = "vam"
        elif close is not None and REP_PRICE_BAND_LO * close <= price <= REP_PRICE_BAND_HI * close:
            verdict[i] = "bb"
            matched_amt_wan[i] = amt / 1e4
        # 带外: 视同无匹配, 走对冲+守卫
    # 第二遍: 对冲(仅无价格证据的负台阶; 有铁证的绝不参与——真注销后的真增发量级巧合不误伤)
    for i, ev in enumerate(evs):
        delta_i = ev["p"] - ev["n"]
        if delta_i <= 0 or used[i] or i in verdict:
            continue
        try:
            d_i = datetime.strptime(ev["d"], "%Y%m%d")
        except ValueError:
            continue
        for j in range(i + 1, n):
            if used[j]:
                continue
            try:
                gap = (datetime.strptime(evs[j]["d"], "%Y%m%d") - d_i).days
            except ValueError:
                continue
            if gap > HEDGE_WINDOW_DAYS:
                break
            delta_j = evs[j]["p"] - evs[j]["n"]
            if delta_j < 0 and abs(delta_j + delta_i) <= max(1e-4, HEDGE_REL_TOL * delta_i):
                used[i] = used[j] = True
                break
    # 第三遍: 窗口过滤 + 计入/剔除计数
    amount = 0.0
    count = 0
    large_skipped = 0
    vam_skipped = 0
    from_buyback = 0
    for i, ev in enumerate(evs):
        delta_wan = ev["p"] - ev["n"]
        if delta_wan <= 0 or used[i]:
            continue
        if ev["d"] > end_incl:
            continue
        if start_excl and ev["d"] <= start_excl:
            continue
        v = verdict.get(i)
        if v == "vam":
            vam_skipped += 1
            continue  # 对赌/激励 0/1 元注销: 公司没花钱, 不是股东回报
        if v == "bb":
            amount += matched_amt_wan[i]
            count += 1
            from_buyback += 1
            continue  # 公告金额铁证, 豁免守卫
        if delta_wan / ev["p"] > MAX_CANCEL_RATIO:
            large_skipped += 1
            continue
        close = ev.get("x")
        if close is None or not math.isfinite(close) or close <= 0:
            continue  # 收盘缺失的事件量保留语义但金额无法计(实测未见, 防御)
        amount += delta_wan * close
        count += 1
    return amount, count, large_skipped, vam_skipped, from_buyback


def compute_buyback_amount(provider, date: datetime) -> tuple[dict[str, float], dict[str, int]]:
    """计算各股 TTM 窗口内的回购注销金额(万元): (amount_map, stats)

    窗口 = 该股归母 TTM 净利润的覆盖时段(market_data.get_ts_code_to_ttm_window, PIT 含业绩
    快报提前、与"TTM估算股息率"的利润源完全同期)——标准式 (去年同季期末, 最新报告期期末],
    年化兜底左端不限。amount_map 含 0.0(窗口内无注销是数值, 合并口径=基础口径本身); 无 TTM
    窗口(无财报)的股票不产出金额(合并口径侧按 0 计)。供 est_bb/static_bb 两个合并口径共用。
    结果由 provider.get_ts_code_to_buyback_amount 按计算日缓存
    """
    history = provider.share_change_history
    if not history.is_ready():
        raise RuntimeError("股本台阶缓存未就绪(首刷未完成), est_bb/static_bb 口径本次降级")
    stats = {
        "bb_window_stocks": 0,  # 有 TTM 窗口的股票(= 有财报)
        "bb_stocks": 0,  # 窗口内注销金额 > 0 的只数
        "bb_amount_wan_total": 0.0,  # 全市场窗口内注销金额合计(万元)
        "bb_events": 0,  # 计入金额的负台阶事件数(对冲后)
        "bb_no_window": 0,  # 有台阶事件但无 TTM 窗口(无财报)无法计入的只数
        "bb_coverage_limited": 0,  # 查询日过早: 窗口左端早于事件覆盖起点, 注销分量可能低估
        "bb_large_skipped": 0,  # 数量级守卫剔除的负台阶笔数(仅无价格证据的台阶, >MAX_CANCEL_RATIO)
        "bb_vam_skipped": 0,  # 交叉验证剔除笔数(对赌/激励 0/1 元注销, vol 匹配且隐含均价≈0)
        "bb_amount_from_buyback": 0,  # 金额改用公告 amount 的笔数(vol 匹配且价格正常, 豁免守卫)
        "bb_vam_ready": 0,  # repurchase 缓存是否就绪(0=未就绪跳过交叉验证, 1=已验证)
    }
    # 交叉验证是增强而非前置: repurchase 缓存未就绪时跳过(不剔除, 维持台阶口径)
    rep_history = provider.repurchase_history
    rep_ready = rep_history.is_ready()
    stats["bb_vam_ready"] = 1 if rep_ready else 0
    coverage = history.coverage_start
    if coverage:
        typical_left = (date - timedelta(days=TTM_WINDOW_LOOKBACK_DAYS)).strftime("%Y%m%d")  # D-16个月(窗口左端最早常态)
        if typical_left < coverage:
            stats["bb_coverage_limited"] = 1
            # 典型窗口完整 = 查询日距今天不超过"保留期 - 典型回看深度"(事件按今天-RETENTION_DAYS 滚动裁剪)
            full_after = (datetime.now() - timedelta(days=RETENTION_DAYS - TTM_WINDOW_LOOKBACK_DAYS)).strftime("%Y%m%d")
            logger.warning(
                f"{date:%Y%m%d} 查询日较早: 典型 TTM 窗口左端 {typical_left} 早于台阶事件覆盖起点 "
                f"{coverage}(保留 {RETENTION_DAYS} 天), 注销分量可能低估(典型窗口完整的查询日 ≥ {full_after})"
            )
    windows, _window_stats = provider.get_ts_code_to_ttm_window(date)
    stats["bb_window_stocks"] = len(windows)
    amount_map: dict[str, float] = {}
    covered = set(windows)
    for ts_code in history.codes():
        if ts_code not in covered:
            stats["bb_no_window"] += 1
    for ts_code, (start_excl, end_incl) in windows.items():
        amount, count, large_skipped, vam_skipped, from_buyback = _negative_amount_wan(
            history.events(ts_code), start_excl, end_incl,
            buyback_records=rep_history.records(ts_code) if rep_ready else None,
        )
        amount_map[ts_code] = amount
        stats["bb_events"] += count
        stats["bb_large_skipped"] += large_skipped
        stats["bb_vam_skipped"] += vam_skipped
        stats["bb_amount_from_buyback"] += from_buyback
        if amount > 0:
            stats["bb_stocks"] += 1
            stats["bb_amount_wan_total"] += amount
    return amount_map, stats
