using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.EntityFrameworkCore;
using Lobsang.Data;

namespace Lobsang.Controllers
{
    /// <summary>
    /// 前台（不用登入）的商品查詢（2026-11-08）：
    ///   GET /api/public/products?q=     關鍵字（名稱、作者、店內碼、條碼）
    ///   GET /api/public/products?code=  用掃到的條碼精確比對（📷 掃碼查詢用）
    /// ⭐ 只回「上架」的商品；價格只給業主自己的售價（查書資料裡的定價、誠品售價在這裡拿掉，業主決定）。
    /// ⭐ 沒給關鍵字也沒給條碼 ⇒ 回空的（前台預設不列出，不讓人一次拿到全部商品）。
    /// ⚠ 不用登入 ⇒ 掛限流（跟搜尋書單同一個規則，以 IP 計）。
    /// ⭐ 每筆帶 related（相關推薦，2026-11-19）：只列上架中的，給店內碼、名稱、售價、第一張封面；前台點了再用店內碼查完整資料。
    /// </summary>
    [ApiController]
    [Route("api/public/products")]
    public class PublicProductsController(AppDbContext db) : ControllerBase
    {
        [HttpGet]
        [EnableRateLimiting(BookRateLimits.Search)]
        public async Task<IActionResult> Search([FromQuery] string? q, [FromQuery] string? code, [FromQuery] int page = 1,
                                                CancellationToken ct = default)
        {
            const int pageSize = 20;
            page = Math.Max(1, page);
            if (string.IsNullOrWhiteSpace(q) && string.IsNullOrWhiteSpace(code))
                return Ok(new { total = 0, page, pageSize, items = Array.Empty<object>() });

            var query = db.Products.AsNoTracking().Where(p => p.IsListed);
            if (!string.IsNullOrWhiteSpace(code))
            {
                var c = code.Replace(" ", "").Replace("-", "");
                // UPC-A 掃到 12 碼、資料存 13 碼（前面補 0）的情況也要對得到
                // ⭐ 2026-12-19 業主：ZDPOS 印的店內碼貼紙（Code 128）也要掃得到 ⇒ 店內碼也比對
                query = query.Where(p => p.Code == c || p.Code == "0" + c || p.Sku == c);
            }
            else query = ProductQueries.Filter(query, q);

            var total = await query.CountAsync(ct);
            var rows = await query.OrderBy(p => p.Name).Skip((page - 1) * pageSize).Take(pageSize).ToListAsync(ct);
            var relIds = rows.Select(p => (p.Id, ids: ProductQueries.ParseRelated(p.RelatedJson))).ToList();
            var allRel = relIds.SelectMany(x => x.ids).Distinct().ToList();
            var relRows = allRel.Count == 0 ? new List<Lobsang.Models.Product>() : await db.Products.AsNoTracking()
                .Where(p => p.IsListed && allRel.Contains(p.Id)).ToListAsync(ct);
            var relMap = relRows.ToDictionary(p => p.Id, p => new
            {
                sku = p.Sku, name = p.Name, salePrice = p.SalePrice,
                cover = ProductQueries.ImageUrl(p)
                        ?? (p.DataJson is "{}" or "" ? null : BookQueries.ParseInfo(p.DataJson)?.Covers.FirstOrDefault()),
            });
            return Ok(new
            {
                total, page, pageSize,
                items = rows.Select(p =>
                {
                    var info = p.DataJson is "{}" or "" ? null : BookQueries.ParseInfo(p.DataJson);
                    if (info is not null) { info.Price = null; info.SalePrice = null; }
                    return new
                    {
                        sku = p.Sku, name = p.Name, code = p.Code, midCategory = p.MidCategory, subCategory = p.SubCategory,
                        salePrice = p.SalePrice, stock = p.Stock, authors = p.Authors, info, image = ProductQueries.ImageUrl(p),
                        related = ProductQueries.ParseRelated(p.RelatedJson).Where(relMap.ContainsKey).Select(id => relMap[id]).ToList(),
                    };
                }),
            });
        }

        /// <summary>
        /// 商品圖片（不用登入）。⚠ 只放行「目前被某個商品當圖片」的檔案 ——
        /// stored_files 裡還有表單附件、人事文件，不能讓人改 id 就撈到。
        /// 不限上架：後台也用這支看圖；圖片本身不是敏感資料（業主 2026-12-19 決定商品圖片公開）。
        /// </summary>
        [HttpGet("images/{id:int}")]
        public async Task<IActionResult> Image(int id, CancellationToken ct = default)
        {
            if (!await db.Products.AsNoTracking().AnyAsync(p => p.ImageFileId == id, ct)) return NotFound();
            var f = await db.StoredFiles.AsNoTracking().FirstOrDefaultAsync(x => x.Id == id && x.OwnerType == "product", ct);
            if (f is null || !f.ContentType.StartsWith("image/")) return NotFound();
            var store = f.Backend == Lobsang.Models.StorageBackend.Gcs
                ? HttpContext.RequestServices.GetService<Lobsang.Services.GcsFileStorage>() as Lobsang.Services.IFileStorage
                : HttpContext.RequestServices.GetRequiredService<Lobsang.Services.LocalFileStorage>();
            if (store is null) return StatusCode(503);
            Stream content;
            try { content = await store.OpenAsync(f.ObjectKey, ct); }
            catch { return NotFound(); }
            // 換圖會換成新的 id ⇒ 同一個網址內容不會變，可以放心讓瀏覽器快取
            Response.Headers.CacheControl = "public, max-age=2592000, immutable";
            return File(content, f.ContentType);
        }
    }
}
