use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, Path, State, rejection::BytesRejection},
    http::{HeaderMap, StatusCode, Uri, header},
    response::{IntoResponse, Response},
    routing::get,
};
use image::{
    ColorType, DynamicImage, ImageDecoder, ImageEncoder, ImageError, ImageFormat, ImageReader,
    Limits, codecs::png::PngEncoder, imageops::FilterType,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::PgPool;
use std::io::Cursor;
use tokio::sync::Semaphore;
use uuid::Uuid;

const MAX_UPLOAD_BYTES: usize = 5 * 1024 * 1024;
const MAX_IMAGE_SIDE: u32 = 4096;
static IMAGE_DECODERS: Semaphore = Semaphore::const_new(2);

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Slot {
    Logo,
    Title,
}

impl Slot {
    fn key(self) -> &'static str {
        match self {
            Self::Logo => "logo",
            Self::Title => "title",
        }
    }

    fn bounds(self) -> (u32, u32) {
        // Three device pixels per CSS pixel at the maximum display size.
        match self {
            Self::Logo => (102, 102),
            Self::Title => (540, 102),
        }
    }
}

#[derive(Default, Serialize)]
struct BrandImages {
    logo: Option<Uuid>,
    title: Option<Uuid>,
}

pub fn router(pool: PgPool) -> Router {
    Router::new()
        .route("/api/v1/platform/branding", get(list))
        .route(
            "/api/v1/platform/branding/{slot}",
            get(read).put(upload).delete(reset),
        )
        .layer(DefaultBodyLimit::max(MAX_UPLOAD_BYTES))
        .with_state(pool)
}

fn error(status: StatusCode, message: &str) -> Response {
    (status, Json(json!({ "message": message }))).into_response()
}

fn storage_error(cause: sqlx::Error) -> Response {
    tracing::warn!(code = ?cause.as_database_error().and_then(|error| error.code()), "brand image storage unavailable");
    error(
        StatusCode::SERVICE_UNAVAILABLE,
        "页眉图片存储暂不可用，请稍后重试",
    )
}

async fn list(State(pool): State<PgPool>) -> Result<Response, Response> {
    let rows =
        sqlx::query_as::<_, (String, Uuid)>("SELECT slot, version FROM platform_brand_images")
            .fetch_all(&pool)
            .await
            .map_err(storage_error)?;
    let mut images = BrandImages::default();
    for (slot, version) in rows {
        match slot.as_str() {
            "logo" => images.logo = Some(version),
            "title" => images.title = Some(version),
            _ => {}
        }
    }
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(images)).into_response())
}

async fn read(State(pool): State<PgPool>, Path(slot): Path<Slot>) -> Result<Response, Response> {
    let png: Option<Vec<u8>> =
        sqlx::query_scalar("SELECT png FROM platform_brand_images WHERE slot=$1")
            .bind(slot.key())
            .fetch_optional(&pool)
            .await
            .map_err(storage_error)?;
    let png = png.ok_or_else(|| error(StatusCode::NOT_FOUND, "此位置使用默认外观"))?;
    Ok((
        [
            (header::CONTENT_TYPE, "image/png"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        png,
    )
        .into_response())
}

async fn upload(
    State(pool): State<PgPool>,
    Path(slot): Path<Slot>,
    headers: HeaderMap,
    uri: Uri,
    body: Result<Bytes, BytesRejection>,
) -> Result<Json<serde_json::Value>, Response> {
    crate::operations::validate_origin(&headers, &uri).map_err(IntoResponse::into_response)?;
    let body =
        body.map_err(|rejection| error(rejection.status(), "无法读取图片，文件大小上限为 5 MiB"))?;
    let permit = IMAGE_DECODERS.try_acquire().map_err(|_| {
        error(
            StatusCode::TOO_MANY_REQUESTS,
            "正在处理其他图片，请稍后重试",
        )
    })?;
    let png = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        normalize_image(slot, &body)
    })
    .await
    .map_err(|_| error(StatusCode::BAD_REQUEST, "无法处理此图片，请换一张图片重试"))?
    .map_err(|message| error(StatusCode::BAD_REQUEST, message))?;
    let version = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO platform_brand_images (slot,version,png) VALUES ($1,$2,$3) \
         ON CONFLICT (slot) DO UPDATE SET version=EXCLUDED.version,png=EXCLUDED.png",
    )
    .bind(slot.key())
    .bind(version)
    .bind(png)
    .execute(&pool)
    .await
    .map_err(storage_error)?;
    Ok(Json(json!({ "version": version })))
}

async fn reset(
    State(pool): State<PgPool>,
    Path(slot): Path<Slot>,
    headers: HeaderMap,
    uri: Uri,
) -> Result<Json<serde_json::Value>, Response> {
    crate::operations::validate_origin(&headers, &uri).map_err(IntoResponse::into_response)?;
    sqlx::query("DELETE FROM platform_brand_images WHERE slot=$1")
        .bind(slot.key())
        .execute(&pool)
        .await
        .map_err(storage_error)?;
    Ok(Json(json!({ "version": null })))
}

fn normalize_image(slot: Slot, input: &[u8]) -> Result<Vec<u8>, &'static str> {
    let format = match image::guess_format(input) {
        Ok(format @ (ImageFormat::Png | ImageFormat::Jpeg | ImageFormat::WebP)) => format,
        _ => return Err("请选择 PNG、JPEG 或 WebP 图片"),
    };
    let mut reader = ImageReader::with_format(Cursor::new(input), format);
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_IMAGE_SIDE);
    limits.max_image_height = Some(MAX_IMAGE_SIDE);
    limits.max_alloc = Some(64 * 1024 * 1024);
    reader.limits(limits.clone());

    let mut decoder = reader.into_decoder().map_err(decode_error)?;
    let (width, height) = decoder.dimensions();
    limits
        .check_dimensions(width, height)
        .map_err(decode_error)?;
    limits
        .reserve(decoder.total_bytes())
        .map_err(decode_error)?;
    let orientation = decoder.orientation().map_err(decode_error)?;
    let mut image = DynamicImage::from_decoder(decoder).map_err(decode_error)?;
    image.apply_orientation(orientation);

    let (width, height) = slot.bounds();
    if image.width() > width || image.height() > height {
        image = image.resize(width, height, FilterType::Triangle);
    }
    let pixels = image.into_rgba8();
    let mut png = Vec::new();
    PngEncoder::new(&mut png)
        .write_image(
            pixels.as_raw(),
            pixels.width(),
            pixels.height(),
            ColorType::Rgba8.into(),
        )
        .map_err(|_| "无法生成页眉图片，请换一张图片重试")?;
    Ok(png)
}

fn decode_error(error: ImageError) -> &'static str {
    match error {
        ImageError::Limits(_) => "图片尺寸或解码大小超过上限，最长边须在 4096 像素以内",
        _ => "无法读取图片，请选择有效的 PNG、JPEG 或 WebP 文件",
    }
}
