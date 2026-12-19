using System.ComponentModel.DataAnnotations;

namespace Lobsang.Models
{
    /*
     * 桌位控管（2026-12-19 業主）：店員用手機在後台看每一桌坐了多久、剩幾分鐘、有沒有超時。
     * ⭐ 只給後台店員用（前台不放）；只提醒、不算錢 —— 延長、加收照常在 ZDPOS 處理。
     * ⭐ 跟 ZDPOS 沒有連動（中鼎沒有開放介面），入座、結束由店員在這裡另外按。
     * ⭐ 時間一律存台灣時間（UtcNow + 8），跟其他表一致。
     */

    /// <summary>桌子。桌號是數字（業主：1～20 號），不記座位數</summary>
    public class SeatTable : IAuditable
    {
        public int Id { get; set; }
        public int InstitutionId { get; set; }

        /// <summary>桌號（同一機構內不重複）</summary>
        public int No { get; set; }

        /// <summary>補充說明（例「窗邊」），可空白</summary>
        [MaxLength(50)]
        public string? Note { get; set; }

        /// <summary>停用的桌子不出現在總覽（不刪，舊紀錄還要對得到）</summary>
        public bool IsActive { get; set; } = true;

        public DateTime CreatedAt { get; set; }
        public DateTime UpdatedAt { get; set; }
        public int? CreatedBy { get; set; }
        public int? UpdatedBy { get; set; }
    }

    /// <summary>入座方案（例：入場 1 小時＝60 分、藏書家會員＝不限時）</summary>
    public class SeatPlan : IAuditable
    {
        public int Id { get; set; }
        public int InstitutionId { get; set; }

        [MaxLength(50)]
        public string Name { get; set; } = "";

        /// <summary>可坐幾分鐘；null＝不限時（只記入座時間）</summary>
        public int? Minutes { get; set; }

        public int SortOrder { get; set; }
        public bool IsActive { get; set; } = true;

        public DateTime CreatedAt { get; set; }
        public DateTime UpdatedAt { get; set; }
        public int? CreatedBy { get; set; }
        public int? UpdatedBy { get; set; }
    }

    /// <summary>
    /// 營業時間與固定公休（每個機構一筆，2026-12-19 桌位儀表板算使用率用）。
    /// 業主：09:30～17:30，星期一公休。
    /// </summary>
    public class SeatSetting : IAuditable
    {
        public int Id { get; set; }
        public int InstitutionId { get; set; }

        /// <summary>開店時間（從 0 點算起的分鐘數，例 09:30＝570）</summary>
        public int OpenMinute { get; set; } = 570;

        /// <summary>打烊時間（分鐘數，例 17:30＝1050）</summary>
        public int CloseMinute { get; set; } = 1050;

        /// <summary>固定公休的星期（逗號分隔，0＝日、1＝一…6＝六；例 "1"＝星期一）</summary>
        [MaxLength(20)]
        public string ClosedWeekdays { get; set; } = "1";

        public DateTime CreatedAt { get; set; }
        public DateTime UpdatedAt { get; set; }
        public int? CreatedBy { get; set; }
        public int? UpdatedBy { get; set; }
    }

    /// <summary>公休日（國定假日、臨時公休；後台「桌位設定」自己加減）</summary>
    public class SeatHoliday : IAuditable
    {
        public int Id { get; set; }
        public int InstitutionId { get; set; }
        public DateOnly Date { get; set; }

        [MaxLength(50)]
        public string Name { get; set; } = "";

        public DateTime CreatedAt { get; set; }
        public DateTime UpdatedAt { get; set; }
        public int? CreatedBy { get; set; }
        public int? UpdatedBy { get; set; }
    }

    /// <summary>
    /// 一次入座。EndAt 是 null ＝還坐著。
    /// ⭐ 方案名稱、分鐘數在入座當下抄一份：之後改方案，舊紀錄不會跟著變。
    /// ⭐ 併桌（鎖桌）：主桌是 TableId，一起鎖住的其他桌放 LinkedJson（JSON 陣列，桌子 id）。
    /// </summary>
    public class SeatSession : IAuditable
    {
        public int Id { get; set; }
        public int InstitutionId { get; set; }

        public int TableId { get; set; }

        /// <summary>併桌時一起鎖住的其他桌（桌子 id 的 JSON 陣列，例 [3,4]）</summary>
        [MaxLength(500)]
        public string LinkedJson { get; set; } = "[]";

        public int? PlanId { get; set; }

        [MaxLength(50)]
        public string PlanName { get; set; } = "";

        /// <summary>方案的分鐘數（抄下來的）；null＝不限時</summary>
        public int? PlanMinutes { get; set; }

        /// <summary>延長的分鐘數（可以按好幾次，累加）</summary>
        public int ExtraMinutes { get; set; }

        /// <summary>人數（可空白）</summary>
        public int? Guests { get; set; }

        [MaxLength(200)]
        public string? Note { get; set; }

        public DateTime StartAt { get; set; }
        public DateTime? EndAt { get; set; }

        public DateTime CreatedAt { get; set; }
        public DateTime UpdatedAt { get; set; }
        public int? CreatedBy { get; set; }
        public int? UpdatedBy { get; set; }
    }
}
