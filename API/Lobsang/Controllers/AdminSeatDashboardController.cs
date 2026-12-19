using System.Security.Claims;
using System.Text.Json;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using Lobsang.Auth;
using Lobsang.Data;
using Lobsang.Models;

namespace Lobsang.Controllers
{
    /// <summary>
    /// 桌位儀表板（2026-12-19 業主，只給管理員：table.dashboard）。資料全部來自桌位控管的入座紀錄（seat_sessions）。
    ///   GET /api/admin/seat-dashboard?from=2026-12-01&amp;to=2026-12-19
    /// ⭐ 公休日（固定公休星期＋公休日列表）不算營業天，不進使用率、熱度圖、每日趨勢。
    /// ⭐ 使用率＝營業時間內有人坐的「桌×分鐘」÷（營業分鐘 × 桌數），併桌算多張桌；營業時間外坐的不算使用率，但停留時間照實際。
    /// ⭐ 還沒按結束的，算到現在為止。今天只算到現在（還沒過的時間不算進分母）。
    /// ⚠ 桌數用「目前啟用的桌子數」：中途增減桌子，舊日期的使用率會跟著用新桌數算。
    /// </summary>
    [ApiController]
    [Route("api/admin/seat-dashboard")]
    [RequirePermission("table.dashboard")]
    public class AdminSeatDashboardController(AppDbContext db) : ControllerBase
    {
        private int InstitutionId => int.Parse(User.FindFirstValue("inst")!);

        private record Seg(SeatSession S, DateTime Start, DateTime End, List<int> TableIds, int Tables, DateTime? Due);

        [HttpGet]
        public async Task<IActionResult> Get([FromQuery] DateOnly? from, [FromQuery] DateOnly? to, CancellationToken ct = default)
        {
            var now = DateTime.SpecifyKind(DateTime.UtcNow.AddHours(8), DateTimeKind.Unspecified);
            var today = DateOnly.FromDateTime(now);
            var t = to ?? today;
            var f = from ?? t.AddDays(-6);
            if (f > t) (f, t) = (t, f);
            if (t.DayNumber - f.DayNumber > 366) return BadRequest(new { message = "日期範圍最多一年" });

            var hours = await SeatHours.LoadAsync(db, InstitutionId);
            var holidays = (await db.SeatHolidays.AsNoTracking().Where(h => h.InstitutionId == InstitutionId)
                .Select(h => new { h.Date, h.Name }).ToListAsync(ct)).ToDictionary(h => h.Date, h => h.Name);
            var tables = await db.SeatTables.AsNoTracking().Where(x => x.InstitutionId == InstitutionId).ToListAsync(ct);
            var tableNo = tables.ToDictionary(x => x.Id, x => x.No);
            var totalTables = tables.Count(x => x.IsActive);

            var rangeStart = f.ToDateTime(TimeOnly.MinValue);
            var rangeEnd = t.AddDays(1).ToDateTime(TimeOnly.MinValue);
            var todayStart = today.ToDateTime(TimeOnly.MinValue);
            var qStart = rangeStart < todayStart ? rangeStart : todayStart;
            var qEnd = rangeEnd > todayStart.AddDays(1) ? rangeEnd : todayStart.AddDays(1);
            var raw = await db.SeatSessions.AsNoTracking()
                .Where(s => s.InstitutionId == InstitutionId && s.StartAt < qEnd && (s.EndAt == null || s.EndAt > qStart))
                .OrderBy(s => s.StartAt).ToListAsync(ct);
            var segs = raw.Select(s =>
            {
                var ids = ParseIds(s.LinkedJson).Prepend(s.TableId).Distinct().ToList();
                var end = s.EndAt ?? now;
                if (end > now) end = now;
                if (end < s.StartAt) end = s.StartAt;
                DateTime? due = s.PlanMinutes is int m ? s.StartAt.AddMinutes(m + s.ExtraMinutes) : null;
                return new Seg(s, s.StartAt, end, ids, ids.Count, due);
            }).ToList();

            bool IsClosed(DateOnly d) => hours.Closed.Contains((int)d.DayOfWeek) || holidays.ContainsKey(d);
            (DateTime a, DateTime b) Window(DateOnly d)
            {
                var a = d.ToDateTime(TimeOnly.MinValue).AddMinutes(hours.OpenMinute);
                var b = d.ToDateTime(TimeOnly.MinValue).AddMinutes(hours.CloseMinute);
                if (b > now) b = now;
                return (a, b < a ? a : b);
            }
            static double Overlap(DateTime a1, DateTime a2, DateTime b1, DateTime b2)
            {
                var s = a1 > b1 ? a1 : b1; var e = a2 < b2 ? a2 : b2;
                return e > s ? (e - s).TotalMinutes : 0;
            }
            static double Stay(Seg g) => (g.End - g.Start).TotalMinutes;
            static double Over(Seg g) => g.Due is DateTime d && g.End > d ? (g.End - d).TotalMinutes : 0;
            // 同時有幾桌有人：掃描線，回傳（最多幾桌、客滿過幾次）
            (int peak, int fullTimes) Sweep(IEnumerable<Seg> list, DateTime a, DateTime b)
            {
                var ev = new List<(DateTime at, int d)>();
                foreach (var g in list)
                {
                    var s = g.Start > a ? g.Start : a; var e = g.End < b ? g.End : b;
                    if (e <= s) continue;
                    ev.Add((s, g.Tables)); ev.Add((e, -g.Tables));
                }
                int cur = 0, peak = 0, full = 0;
                foreach (var x in ev.OrderBy(x => x.at).ThenBy(x => x.d))   // 同一刻先離開再入座
                {
                    var before = cur;
                    cur += x.d;
                    peak = Math.Max(peak, cur);
                    if (totalTables > 0 && before < totalTables && cur >= totalTables) full++;
                }
                return (peak, full);
            }

            // ---------- 範圍內 ----------
            var inRange = segs.Where(g => g.Start >= rangeStart && g.Start < rangeEnd).ToList();
            var lastDay = t < today ? t : today;
            var days = new List<DateOnly>();
            for (var d = f; d <= lastDay; d = d.AddDays(1)) days.Add(d);
            var openDays = days.Where(d => !IsClosed(d)).ToList();

            double usedTableMin = 0, capTableMin = 0;
            foreach (var d in openDays)
            {
                var (a, b) = Window(d);
                capTableMin += (b - a).TotalMinutes * totalTables;
                usedTableMin += segs.Sum(g => Overlap(g.Start, g.End, a, b) * g.Tables);
            }

            var timed = inRange.Where(g => g.Due is not null).ToList();
            var overList = timed.Where(g => Over(g) >= 1).ToList();
            var summary = new
            {
                groups = inRange.Count,
                guests = inRange.Sum(g => g.S.Guests ?? 0),
                guestsFilled = inRange.Count(g => g.S.Guests is not null),
                avgStay = inRange.Count == 0 ? 0 : Math.Round(inRange.Average(Stay)),
                overtime = overList.Count,
                overtimeRate = timed.Count == 0 ? 0 : Math.Round(100.0 * overList.Count / timed.Count, 1),
                avgOvertime = overList.Count == 0 ? 0 : Math.Round(overList.Average(Over)),
                utilization = capTableMin <= 0 ? 0 : Math.Round(100.0 * usedTableMin / capTableMin, 1),
                openDays = openDays.Count,
            };

            // ---------- 熱度圖：星期 × 半小時，平均幾桌有人 ----------
            var weekdays = new[] { 1, 2, 3, 4, 5, 6, 0 }.Where(w => !hours.Closed.Contains(w)).ToList();
            var slots = new List<int>();
            for (var m = hours.OpenMinute; m < hours.CloseMinute; m += 30) slots.Add(m);
            var heatSum = new double[7, slots.Count];
            var heatCnt = new int[7, slots.Count];
            foreach (var d in openDays)
            {
                var w = (int)d.DayOfWeek;
                var day0 = d.ToDateTime(TimeOnly.MinValue);
                for (var i = 0; i < slots.Count; i++)
                {
                    var a = day0.AddMinutes(slots[i]);
                    var b = day0.AddMinutes(Math.Min(slots[i] + 30, hours.CloseMinute));
                    if (a >= now) continue;                 // 還沒到的時段不算
                    if (b > now) b = now;
                    var len = (b - a).TotalMinutes;
                    if (len <= 0) continue;
                    heatSum[w, i] += segs.Sum(g => Overlap(g.Start, g.End, a, b) * g.Tables) / len;
                    heatCnt[w, i]++;
                }
            }
            var heat = new
            {
                slots = slots.Select(SeatHours.Fmt),
                rows = weekdays.Select(w => new
                {
                    weekday = w,
                    values = Enumerable.Range(0, slots.Count)
                        .Select(i => heatCnt[w, i] == 0 ? (double?)null : Math.Round(heatSum[w, i] / heatCnt[w, i], 1)),
                }),
            };

            // ---------- 每日 ----------
            var daily = days.Select(d =>
            {
                var day0 = d.ToDateTime(TimeOnly.MinValue);
                var started = inRange.Where(g => DateOnly.FromDateTime(g.Start) == d).ToList();
                var closed = IsClosed(d);
                double util = 0;
                if (!closed)
                {
                    var (a, b) = Window(d);
                    var cap = (b - a).TotalMinutes * totalTables;
                    util = cap <= 0 ? 0 : Math.Round(100.0 * segs.Sum(g => Overlap(g.Start, g.End, a, b) * g.Tables) / cap, 1);
                }
                var (peak, full) = Sweep(segs, day0, day0.AddDays(1));
                return new
                {
                    date = d.ToString("yyyy-MM-dd"), weekday = (int)d.DayOfWeek, closed,
                    holiday = holidays.TryGetValue(d, out var hn) ? hn : null,
                    groups = started.Count, guests = started.Sum(g => g.S.Guests ?? 0),
                    avgStay = started.Count == 0 ? 0 : Math.Round(started.Average(Stay)),
                    overtime = started.Count(g => Over(g) >= 1),
                    utilization = util, peak, fullTimes = full,
                };
            }).ToList();

            // ---------- 方案、各桌 ----------
            var plans = inRange.GroupBy(g => g.S.PlanName).Select(gr =>
            {
                var tm = gr.Where(g => g.Due is not null).ToList();
                var ov = tm.Where(g => Over(g) >= 1).ToList();
                return new
                {
                    plan = gr.Key, groups = gr.Count(), guests = gr.Sum(g => g.S.Guests ?? 0),
                    avgStay = Math.Round(gr.Average(Stay)),
                    overtime = ov.Count, avgOvertime = ov.Count == 0 ? 0 : Math.Round(ov.Average(Over)),
                    timed = tm.Count > 0,
                };
            }).OrderByDescending(x => x.groups).ToList();

            var perTable = tables.Where(x => x.IsActive || inRange.Any(g => g.TableIds.Contains(x.Id))).OrderBy(x => x.No).Select(x =>
            {
                var used = inRange.Where(g => g.TableIds.Contains(x.Id)).ToList();
                return new { no = x.No, active = x.IsActive, times = used.Count, minutes = Math.Round(used.Sum(Stay)) };
            }).ToList();

            // ---------- 今天即時 ----------
            var openNow = segs.Where(g => g.S.EndAt is null).ToList();
            var todaySegs = segs.Where(g => g.Start >= todayStart).ToList();
            var (tPeak, tFull) = Sweep(segs, todayStart, now);
            var live = new
            {
                busyTables = openNow.Sum(g => g.Tables), totalTables,
                groupsNow = openNow.Count, guestsNow = openNow.Sum(g => g.S.Guests ?? 0),
                todayGroups = todaySegs.Count, todayGuests = todaySegs.Sum(g => g.S.Guests ?? 0),
                todayPeak = tPeak, todayFullTimes = tFull,
                todayClosed = IsClosed(today),
            };

            // ---------- 明細（匯出用）----------
            var rows = inRange.Select(g => new
            {
                tableNo = tableNo.GetValueOrDefault(g.S.TableId),
                linkedNos = g.TableIds.Skip(1).Select(id => tableNo.GetValueOrDefault(id)).ToList(),
                plan = g.S.PlanName, guests = g.S.Guests, note = g.S.Note,
                start = g.S.StartAt, end = g.S.EndAt,
                stay = Math.Round(Stay(g)), over = Math.Round(Over(g)),
            });

            return Ok(new
            {
                now, from = f.ToString("yyyy-MM-dd"), to = t.ToString("yyyy-MM-dd"),
                hours = new { open = SeatHours.Fmt(hours.OpenMinute), close = SeatHours.Fmt(hours.CloseMinute), closedWeekdays = hours.Closed },
                live, summary, heat, daily, plans, tables = perTable, rows,
            });
        }

        private static List<int> ParseIds(string? json)
        {
            if (string.IsNullOrWhiteSpace(json)) return [];
            try { return JsonSerializer.Deserialize<List<int>>(json) ?? []; } catch (JsonException) { return []; }
        }
    }
}
