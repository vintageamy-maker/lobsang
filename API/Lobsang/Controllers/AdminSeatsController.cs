using System.Security.Claims;
using System.Text.Json;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using Lobsang.Auth;
using Lobsang.Data;
using Lobsang.Models;
using Lobsang.Services;

namespace Lobsang.Controllers
{
    public record StartSeatRequest(int TableId, int? PlanId, int? Guests, string? Note);
    public record ExtendSeatRequest(int Minutes);
    public record MoveSeatRequest(int TableId);
    public record LinkSeatRequest(List<int> TableIds);
    public record EditSeatRequest(int? Guests, string? Note);
    public record SaveSeatTableRequest(int No, string? Note, bool IsActive);
    public record SaveSeatPlanRequest(string Name, int? Minutes, int SortOrder, bool IsActive);
    public record SaveSeatHoursRequest(string Open, string Close, List<int>? ClosedWeekdays);
    public record SaveSeatHolidayRequest(string Date, string? Name);

    /// <summary>營業時間設定（儀表板和設定頁共用）</summary>
    internal static class SeatHours
    {
        public record Hours(int OpenMinute, int CloseMinute, List<int> Closed);

        public static async Task<Hours> LoadAsync(AppDbContext db, int inst)
        {
            var s = await db.SeatSettings.AsNoTracking().FirstOrDefaultAsync(x => x.InstitutionId == inst);
            // 沒設定過就用業主說的 09:30～17:30、星期一公休
            if (s is null) return new Hours(570, 1050, [1]);
            var closed = s.ClosedWeekdays.Split(',', StringSplitOptions.RemoveEmptyEntries)
                .Select(x => int.TryParse(x, out var n) ? n : -1).Where(n => n is >= 0 and <= 6).ToList();
            return new Hours(s.OpenMinute, s.CloseMinute, closed);
        }

        public static string Fmt(int m) => $"{m / 60:00}:{m % 60:00}";

        public static int? Parse(string? s)
        {
            if (string.IsNullOrWhiteSpace(s)) return null;
            var p = s.Trim().Split(':');
            if (p.Length != 2 || !int.TryParse(p[0], out var h) || !int.TryParse(p[1], out var m) || h is < 0 or > 24 || m is < 0 or > 59) return null;
            var v = h * 60 + m;
            return v <= 1440 ? v : null;
        }
    }

    /// <summary>
    /// 桌位控管（2026-12-19 業主）：店員用手機看每桌坐多久、剩幾分、超時沒；入座、延長、換桌、併桌、結束。
    /// ⭐ 只提醒、不算錢（業主決定），延長或加收照常在 ZDPOS 處理。
    /// ⭐ 回傳 now（伺服器的台灣時間）：手機時間可能不準，前端用「伺服器時間＋經過的秒數」算剩幾分。
    /// ⭐ table.manage＝店員操作；table.config＝桌子、方案設定（業主：只給管理員，系統管理員自動擁有）。
    /// </summary>
    [ApiController]
    [Route("api/admin/seats")]
    [RequirePermission("table.manage")]
    public class AdminSeatsController(AppDbContext db, AuditLogger audit) : ControllerBase
    {
        private int InstitutionId => int.Parse(User.FindFirstValue("inst")!);
        // ⚠ 要標成 Unspecified：UtcNow 加 8 小時後 Kind 還是 Utc，JSON 會多一個「Z」，
        //   前端當成 UTC 解析就差 8 小時（2026-12-19 實測剛入座就顯示超時 420 分）。資料庫讀回來的是 Unspecified，兩邊要一致
        private static DateTime Now => DateTime.SpecifyKind(DateTime.UtcNow.AddHours(8), DateTimeKind.Unspecified);

        /// <summary>總覽：啟用中的桌子（照桌號）＋各桌目前的入座、可選的方案</summary>
        [HttpGet]
        public async Task<IActionResult> Overview()
        {
            var tables = await db.SeatTables.AsNoTracking().Where(t => t.InstitutionId == InstitutionId && t.IsActive)
                .OrderBy(t => t.No).ToListAsync();
            var open = await OpenSessionsAsync();
            var plans = await db.SeatPlans.AsNoTracking().Where(p => p.InstitutionId == InstitutionId && p.IsActive)
                .OrderBy(p => p.SortOrder).ThenBy(p => p.Id).ToListAsync();
            var allTables = await db.SeatTables.AsNoTracking().Where(t => t.InstitutionId == InstitutionId)
                .ToDictionaryAsync(t => t.Id, t => t.No);
            return Ok(new
            {
                now = Now,
                tables = tables.Select(t => new { t.Id, t.No, t.Note }),
                // 每一筆還坐著的入座；前端用 tableId／linkedIds 對到格子
                sessions = open.Select(s => ToDto(s, allTables)),
                plans = plans.Select(p => new { p.Id, p.Name, p.Minutes }),
            });
        }

        [HttpPost("sessions")]
        public async Task<IActionResult> Start(StartSeatRequest r)
        {
            if (await TableAsync(r.TableId) is not { } table) return BadRequest(new { message = "找不到這一桌" });
            if (await BusyTablesAsync() is var busy && busy.Contains(r.TableId)) return Conflict(new { message = $"{table.No} 號桌已經有人了，畫面重新整理一下" });
            if (r.Guests is < 0 or > 99) return BadRequest(new { message = "人數要在 0～99" });
            SeatPlan? plan = null;
            if (r.PlanId is int pid)
            {
                plan = await db.SeatPlans.FirstOrDefaultAsync(p => p.Id == pid && p.InstitutionId == InstitutionId);
                if (plan is null) return BadRequest(new { message = "找不到這個方案" });
            }
            var s = new SeatSession
            {
                InstitutionId = InstitutionId, TableId = table.Id, PlanId = plan?.Id,
                PlanName = plan?.Name ?? "不限時", PlanMinutes = plan?.Minutes,
                Guests = r.Guests, Note = Cut(r.Note?.Trim(), 200), StartAt = Now,
            };
            db.SeatSessions.Add(s);
            await db.SaveChangesAsync();
            audit.Log("seat.start", "seat_session", s.Id, null, new { table = table.No, s.PlanName, s.Guests, s.Note });
            await db.SaveChangesAsync();
            return Ok(new { id = s.Id });
        }

        [HttpPost("sessions/{id:int}/extend")]
        public async Task<IActionResult> Extend(int id, ExtendSeatRequest r)
        {
            if (await OpenAsync(id) is not { } s) return NotFound(new { message = "這一桌已經結束了，畫面重新整理一下" });
            if (s.PlanMinutes is null) return BadRequest(new { message = "不限時的不用延長" });
            if (r.Minutes is < -240 or > 480 or 0) return BadRequest(new { message = "延長的分鐘數不對" });
            var before = s.ExtraMinutes;
            s.ExtraMinutes = Math.Max(-(s.PlanMinutes ?? 0), s.ExtraMinutes + r.Minutes);
            audit.Log("seat.extend", "seat_session", s.Id, new { extra = before }, new { extra = s.ExtraMinutes });
            await db.SaveChangesAsync();
            return Ok(new { id = s.Id });
        }

        [HttpPost("sessions/{id:int}/move")]
        public async Task<IActionResult> Move(int id, MoveSeatRequest r)
        {
            if (await OpenAsync(id) is not { } s) return NotFound(new { message = "這一桌已經結束了，畫面重新整理一下" });
            if (await TableAsync(r.TableId) is not { } table) return BadRequest(new { message = "找不到要換過去的桌子" });
            var linked = ParseIds(s.LinkedJson);
            var busy = await BusyTablesAsync(exceptSession: s.Id);
            if (busy.Contains(table.Id)) return Conflict(new { message = $"{table.No} 號桌已經有人了" });
            var before = s.TableId;
            s.TableId = table.Id;
            s.LinkedJson = JsonSerializer.Serialize(linked.Where(x => x != table.Id).ToList());
            audit.Log("seat.move", "seat_session", s.Id, new { tableId = before }, new { tableId = table.Id });
            await db.SaveChangesAsync();
            return Ok(new { id = s.Id });
        }

        /// <summary>併桌（鎖桌）：把其他桌一起鎖在這次入座上。傳空陣列＝取消併桌</summary>
        [HttpPost("sessions/{id:int}/link")]
        public async Task<IActionResult> Link(int id, LinkSeatRequest r)
        {
            if (await OpenAsync(id) is not { } s) return NotFound(new { message = "這一桌已經結束了，畫面重新整理一下" });
            var want = (r.TableIds ?? []).Where(x => x != s.TableId).Distinct().Take(10).ToList();
            var valid = await db.SeatTables.Where(t => t.InstitutionId == InstitutionId && t.IsActive && want.Contains(t.Id))
                .Select(t => new { t.Id, t.No }).ToListAsync();
            if (valid.Count != want.Count) return BadRequest(new { message = "有桌子找不到" });
            var busy = await BusyTablesAsync(exceptSession: s.Id);
            if (valid.FirstOrDefault(t => busy.Contains(t.Id)) is { } taken) return Conflict(new { message = $"{taken.No} 號桌已經有人了" });
            var before = s.LinkedJson;
            s.LinkedJson = JsonSerializer.Serialize(want);
            audit.Log("seat.link", "seat_session", s.Id, new { linked = before }, new { linked = s.LinkedJson });
            await db.SaveChangesAsync();
            return Ok(new { id = s.Id });
        }

        [HttpPut("sessions/{id:int}")]
        public async Task<IActionResult> Edit(int id, EditSeatRequest r)
        {
            if (await OpenAsync(id) is not { } s) return NotFound(new { message = "這一桌已經結束了，畫面重新整理一下" });
            if (r.Guests is < 0 or > 99) return BadRequest(new { message = "人數要在 0～99" });
            s.Guests = r.Guests;
            s.Note = Cut(r.Note?.Trim(), 200);
            await db.SaveChangesAsync();
            return Ok(new { id = s.Id });
        }

        [HttpPost("sessions/{id:int}/end")]
        public async Task<IActionResult> End(int id)
        {
            if (await OpenAsync(id) is not { } s) return NotFound(new { message = "這一桌已經結束了，畫面重新整理一下" });
            s.EndAt = Now;
            audit.Log("seat.end", "seat_session", s.Id, null, new { s.StartAt, s.EndAt });
            await db.SaveChangesAsync();
            return Ok(new { id = s.Id });
        }

        /// <summary>某一天的紀錄（預設今天，台灣日期）：那天入座的全部，含還沒結束的</summary>
        [HttpGet("sessions")]
        public async Task<IActionResult> Log([FromQuery] DateOnly? date)
        {
            var d = date ?? DateOnly.FromDateTime(Now);
            var from = d.ToDateTime(TimeOnly.MinValue);
            var to = from.AddDays(1);
            var rows = await db.SeatSessions.AsNoTracking()
                .Where(s => s.InstitutionId == InstitutionId && s.StartAt >= from && s.StartAt < to)
                .OrderBy(s => s.StartAt).ToListAsync();
            var allTables = await db.SeatTables.AsNoTracking().Where(t => t.InstitutionId == InstitutionId)
                .ToDictionaryAsync(t => t.Id, t => t.No);
            return Ok(new { now = Now, date = d, items = rows.Select(s => ToDto(s, allTables)) });
        }

        // ---------- 設定（table.config）----------

        [HttpGet("config")]
        [RequirePermission("table.config")]
        public async Task<IActionResult> Config()
        {
            var tables = await db.SeatTables.AsNoTracking().Where(t => t.InstitutionId == InstitutionId).OrderBy(t => t.No).ToListAsync();
            var plans = await db.SeatPlans.AsNoTracking().Where(p => p.InstitutionId == InstitutionId)
                .OrderBy(p => p.SortOrder).ThenBy(p => p.Id).ToListAsync();
            var hours = await SeatHours.LoadAsync(db, InstitutionId);
            var holidays = await db.SeatHolidays.AsNoTracking().Where(h => h.InstitutionId == InstitutionId)
                .OrderBy(h => h.Date).ToListAsync();
            return Ok(new
            {
                tables = tables.Select(t => new { t.Id, t.No, t.Note, t.IsActive }),
                plans = plans.Select(p => new { p.Id, p.Name, p.Minutes, p.SortOrder, p.IsActive }),
                hours = new { open = SeatHours.Fmt(hours.OpenMinute), close = SeatHours.Fmt(hours.CloseMinute), closedWeekdays = hours.Closed },
                holidays = holidays.Select(h => new { h.Id, date = h.Date.ToString("yyyy-MM-dd"), h.Name }),
            });
        }

        /// <summary>營業時間（"09:30"）與固定公休星期（0＝日…6＝六）</summary>
        [HttpPut("config/hours")]
        [RequirePermission("table.config")]
        public async Task<IActionResult> SaveHours(SaveSeatHoursRequest r)
        {
            if (SeatHours.Parse(r.Open) is not int open || SeatHours.Parse(r.Close) is not int close || close <= open)
                return BadRequest(new { message = "營業時間格式不對（例 09:30～17:30，打烊要晚於開店）" });
            var days = (r.ClosedWeekdays ?? []).Where(d => d is >= 0 and <= 6).Distinct().OrderBy(d => d).ToList();
            var s = await db.SeatSettings.FirstOrDefaultAsync(x => x.InstitutionId == InstitutionId);
            if (s is null) { s = new SeatSetting { InstitutionId = InstitutionId }; db.SeatSettings.Add(s); }
            var before = new { s.OpenMinute, s.CloseMinute, s.ClosedWeekdays };
            s.OpenMinute = open; s.CloseMinute = close; s.ClosedWeekdays = string.Join(",", days);
            audit.Log("seat.hours.save", "seat_setting", s.Id, before, new { s.OpenMinute, s.CloseMinute, s.ClosedWeekdays });
            await db.SaveChangesAsync();
            return Ok(new { ok = true });
        }

        [HttpPost("config/holidays")]
        [RequirePermission("table.config")]
        public async Task<IActionResult> AddHoliday(SaveSeatHolidayRequest r)
        {
            if (!DateOnly.TryParse(r.Date, out var d)) return BadRequest(new { message = "日期格式不對" });
            if (await db.SeatHolidays.AnyAsync(h => h.InstitutionId == InstitutionId && h.Date == d))
                return BadRequest(new { message = $"{d:yyyy-MM-dd} 已經是公休日了" });
            var h = new SeatHoliday { InstitutionId = InstitutionId, Date = d, Name = Cut(r.Name?.Trim(), 50) ?? "公休" };
            db.SeatHolidays.Add(h);
            await db.SaveChangesAsync();
            audit.Log("seat.holiday.add", "seat_holiday", h.Id, null, new { date = d.ToString("yyyy-MM-dd"), h.Name });
            await db.SaveChangesAsync();
            return Ok(new { h.Id });
        }

        [HttpDelete("config/holidays/{id:int}")]
        [RequirePermission("table.config")]
        public async Task<IActionResult> RemoveHoliday(int id)
        {
            var h = await db.SeatHolidays.FirstOrDefaultAsync(x => x.Id == id && x.InstitutionId == InstitutionId);
            if (h is null) return NotFound(new { message = "找不到這一天" });
            db.SeatHolidays.Remove(h);
            audit.Log("seat.holiday.remove", "seat_holiday", h.Id, new { date = h.Date.ToString("yyyy-MM-dd"), h.Name }, null);
            await db.SaveChangesAsync();
            return NoContent();
        }

        [HttpPost("config/tables")]
        [RequirePermission("table.config")]
        public Task<IActionResult> AddTable(SaveSeatTableRequest r) => SaveTable(null, r);

        [HttpPut("config/tables/{id:int}")]
        [RequirePermission("table.config")]
        public Task<IActionResult> UpdateTable(int id, SaveSeatTableRequest r) => SaveTable(id, r);

        private async Task<IActionResult> SaveTable(int? id, SaveSeatTableRequest r)
        {
            if (r.No is < 1 or > 9999) return BadRequest(new { message = "桌號要是 1～9999 的數字" });
            if (await db.SeatTables.AnyAsync(t => t.InstitutionId == InstitutionId && t.No == r.No && t.Id != id))
                return BadRequest(new { message = $"{r.No} 號桌已經有了" });
            SeatTable t;
            if (id is int tid)
            {
                var found = await db.SeatTables.FirstOrDefaultAsync(x => x.Id == tid && x.InstitutionId == InstitutionId);
                if (found is null) return NotFound(new { message = "找不到這一桌" });
                t = found;
                if (!r.IsActive && t.IsActive && (await BusyTablesAsync()).Contains(t.Id))
                    return BadRequest(new { message = "這一桌還有人坐，先結束再停用" });
            }
            else
            {
                t = new SeatTable { InstitutionId = InstitutionId };
                db.SeatTables.Add(t);
            }
            var before = id is null ? null : new { t.No, t.Note, t.IsActive };
            t.No = r.No;
            t.Note = Cut(r.Note?.Trim(), 50);
            t.IsActive = r.IsActive;
            await db.SaveChangesAsync();
            audit.Log("seat.table.save", "seat_table", t.Id, before, new { t.No, t.Note, t.IsActive });
            await db.SaveChangesAsync();
            return Ok(new { t.Id });
        }

        [HttpPost("config/plans")]
        [RequirePermission("table.config")]
        public Task<IActionResult> AddPlan(SaveSeatPlanRequest r) => SavePlan(null, r);

        [HttpPut("config/plans/{id:int}")]
        [RequirePermission("table.config")]
        public Task<IActionResult> UpdatePlan(int id, SaveSeatPlanRequest r) => SavePlan(id, r);

        private async Task<IActionResult> SavePlan(int? id, SaveSeatPlanRequest r)
        {
            if (string.IsNullOrWhiteSpace(r.Name)) return BadRequest(new { message = "請輸入方案名稱" });
            if (r.Minutes is < 1 or > 1440) return BadRequest(new { message = "分鐘數要在 1～1440（不限時就空白）" });
            SeatPlan p;
            if (id is int pid)
                {
                var found = await db.SeatPlans.FirstOrDefaultAsync(x => x.Id == pid && x.InstitutionId == InstitutionId);
                if (found is null) return NotFound(new { message = "找不到這個方案" });
                p = found;
            }
            else
            {
                p = new SeatPlan { InstitutionId = InstitutionId };
                db.SeatPlans.Add(p);
            }
            var before = id is null ? null : new { p.Name, p.Minutes, p.SortOrder, p.IsActive };
            p.Name = Cut(r.Name.Trim(), 50)!;
            p.Minutes = r.Minutes;
            p.SortOrder = r.SortOrder;
            p.IsActive = r.IsActive;
            await db.SaveChangesAsync();
            audit.Log("seat.plan.save", "seat_plan", p.Id, before, new { p.Name, p.Minutes, p.SortOrder, p.IsActive });
            await db.SaveChangesAsync();
            return Ok(new { p.Id });
        }

        // ---------- 共用 ----------

        private Task<List<SeatSession>> OpenSessionsAsync() =>
            db.SeatSessions.AsNoTracking().Where(s => s.InstitutionId == InstitutionId && s.EndAt == null).ToListAsync();

        private Task<SeatSession?> OpenAsync(int id) =>
            db.SeatSessions.FirstOrDefaultAsync(s => s.Id == id && s.InstitutionId == InstitutionId && s.EndAt == null);

        private Task<SeatTable?> TableAsync(int id) =>
            db.SeatTables.FirstOrDefaultAsync(t => t.Id == id && t.InstitutionId == InstitutionId && t.IsActive);

        /// <summary>目前有人的桌子（主桌＋併桌）</summary>
        private async Task<HashSet<int>> BusyTablesAsync(int? exceptSession = null)
        {
            var open = await OpenSessionsAsync();
            return open.Where(s => s.Id != exceptSession)
                .SelectMany(s => ParseIds(s.LinkedJson).Append(s.TableId)).ToHashSet();
        }

        private static object ToDto(SeatSession s, IReadOnlyDictionary<int, int> tableNo)
        {
            var linked = ParseIds(s.LinkedJson);
            return new
            {
                s.Id, s.TableId, tableNo = tableNo.GetValueOrDefault(s.TableId),
                linkedIds = linked, linkedNos = linked.Select(x => tableNo.GetValueOrDefault(x)).ToList(),
                s.PlanName, s.PlanMinutes, s.ExtraMinutes,
                // 可坐到幾點；不限時是 null
                dueAt = s.PlanMinutes is int m ? s.StartAt.AddMinutes(m + s.ExtraMinutes) : (DateTime?)null,
                s.Guests, s.Note, s.StartAt, s.EndAt,
            };
        }

        private static List<int> ParseIds(string? json)
        {
            if (string.IsNullOrWhiteSpace(json)) return [];
            try { return JsonSerializer.Deserialize<List<int>>(json) ?? []; } catch (JsonException) { return []; }
        }

        static string? Cut(string? s, int max) => string.IsNullOrEmpty(s) ? s : s.Length <= max ? s : s[..max];
    }
}
