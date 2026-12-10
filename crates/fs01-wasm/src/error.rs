use fs01_physics::{
    episode::EpisodeError,
    json_lite::JsonError,
    preset_compare::PresetCompareError,
    replay::ReplayError,
    sweep::SweepError,
    wire::WireError,
};

pub const PROTOCOL_VERSION: u32 = 6;
pub const MAX_SAFE_INTEGER: u64 = (1_u64 << 53) - 1;
pub const MAX_SAFE_SEED: u64 = MAX_SAFE_INTEGER;

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ApiError {
    pub code: &'static str,
    pub message: String,
}

impl ApiError {
    #[cold]
    #[inline(never)]
    #[must_use]
    pub fn msg(code: &'static str, message: &str) -> Self {
        Self {
            code,
            message: message.to_owned(),
        }
    }

    #[must_use]
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    #[cold]
    #[inline(never)]
    pub(crate) fn bad_config(message: impl Into<String>) -> Self {
        Self::new("E_BAD_CONFIG", message)
    }

    #[cold]
    #[inline(never)]
    pub(crate) fn bad_message(message: impl Into<String>) -> Self {
        Self::new("E_BAD_MESSAGE", message)
    }

    #[must_use]
    pub fn is_fatal(&self) -> bool {
        matches!(
            self.code,
            "E_PROTOCOL_VERSION"
                | "E_WASM_INIT"
                | "E_BUFFER_DETACHED"
                | "E_NUMERICS"
                | "E_INTERNAL"
        )
    }
}

#[cfg(not(target_arch = "wasm32"))]
impl std::fmt::Display for ApiError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{}: {}", self.code, self.message)
    }
}

#[cfg(not(target_arch = "wasm32"))]
impl std::error::Error for ApiError {}

impl From<ReplayError> for ApiError {
    fn from(error: ReplayError) -> Self {
        Self::new(error.code(), error.message())
    }
}

impl From<JsonError> for ApiError {
    fn from(error: JsonError) -> Self {
        Self::bad_message(error.message)
    }
}

impl From<WireError> for ApiError {
    fn from(error: WireError) -> Self {
        Self::bad_config(error.message)
    }
}

impl From<EpisodeError> for ApiError {
    fn from(error: EpisodeError) -> Self {
        Self::new(error.code, error.message)
    }
}

impl From<PresetCompareError> for ApiError {
    fn from(error: PresetCompareError) -> Self {
        Self::new(error.code, error.message)
    }
}

impl From<SweepError> for ApiError {
    fn from(error: SweepError) -> Self {
        let code = match error.code.as_str() {
            "E_SWEEP_INVALID" => "E_SWEEP_INVALID",
            "E_BAD_CONFIG" => "E_BAD_CONFIG",
            "E_BAD_MESSAGE" => "E_BAD_MESSAGE",
            "E_INFEASIBLE" => "E_INFEASIBLE",
            "E_CANCELLED" => "E_CANCELLED",
            "E_IO" => "E_IO",
            _ => "E_INTERNAL",
        };
        Self::new(code, error.message)
    }
}

pub type ApiResult<T> = Result<T, ApiError>;

pub fn checked_safe_u64(value: f64, label: &str) -> ApiResult<u64> {
    if !value.is_finite() || value < 0.0 || value.fract() != 0.0 || value > MAX_SAFE_INTEGER as f64 {
        return Err(ApiError::bad_config(format!(
            "{label} must be an integer in [0, 2^53-1]"
        )));
    }
    Ok(value as u64)
}

pub fn checked_safe_u32(value: f64, label: &str) -> ApiResult<u32> {
    let parsed = checked_safe_u64(value, label)?;
    u32::try_from(parsed).map_err(|_| {
        ApiError::bad_config(format!("{label} must be an integer in [0, {}]", u32::MAX))
    })
}

pub fn checked_opt_step_hz(step_hz: Option<f64>) -> ApiResult<u32> {
    match step_hz {
        None => Ok(500),
        Some(value) => {
            let parsed = checked_safe_u64(value, "stepHz")?;
            let hz = u32::try_from(parsed)
                .map_err(|_| ApiError::bad_config("stepHz must be 500, 1000, or 2000"))?;
            validate_step_hz(hz)?;
            Ok(hz)
        }
    }
}

pub fn validate_step_hz(step_hz: u32) -> ApiResult<()> {
    if matches!(step_hz, 500 | 1000 | 2000) {
        Ok(())
    } else {
        Err(ApiError::bad_config("stepHz must be 500, 1000, or 2000"))
    }
}

pub fn validate_seed(seed: u64) -> ApiResult<()> {
    if seed <= MAX_SAFE_SEED {
        Ok(())
    } else {
        Err(ApiError::bad_config("seed must be an integer in [0, 2^53-1]"))
    }
}
