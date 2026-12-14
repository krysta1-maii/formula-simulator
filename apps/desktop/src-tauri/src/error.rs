use serde::Serialize;

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopError {
    pub code: String,
    pub message: String,
    pub fatal: bool,
}

impl DesktopError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code: String::from(code),
            message: message.into(),
            fatal: matches!(
                code,
                "E_PROTOCOL_VERSION"
                    | "E_WASM_INIT"
                    | "E_BUFFER_DETACHED"
                    | "E_NUMERICS"
                    | "E_INTERNAL"
            ),
        }
    }

    pub fn protocol_version(message: impl Into<String>) -> Self {
        Self::new("E_PROTOCOL_VERSION", message)
    }

    pub fn bad_message(message: impl Into<String>) -> Self {
        Self::new("E_BAD_MESSAGE", message)
    }

    pub fn bad_config(message: impl Into<String>) -> Self {
        Self::new("E_BAD_CONFIG", message)
    }

    pub fn sweep_invalid(message: impl Into<String>) -> Self {
        Self::new("E_SWEEP_INVALID", message)
    }

    pub fn unsupported(message: impl Into<String>) -> Self {
        Self::new("E_UNSUPPORTED", message)
    }

    pub fn replay_incompatible(message: impl Into<String>) -> Self {
        Self::new("E_REPLAY_INCOMPATIBLE", message)
    }

    pub fn io(message: impl Into<String>) -> Self {
        Self::new("E_IO", message)
    }

    pub fn busy(message: impl Into<String>) -> Self {
        Self::new("E_BUSY", message)
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self {
            code: String::from("E_INTERNAL"),
            message: message.into(),
            fatal: true,
        }
    }
}

impl From<fs01_physics::sweep::ProtocolError> for DesktopError {
    fn from(err: fs01_physics::sweep::ProtocolError) -> Self {
        Self {
            code: err.code,
            message: err.message,
            fatal: err.fatal,
        }
    }
}

impl From<fs01_physics::wire::WireError> for DesktopError {
    fn from(err: fs01_physics::wire::WireError) -> Self {
        Self::bad_config(format!("{}: {}", err.path, err.message))
    }
}

impl From<fs01_physics::episode::EpisodeError> for DesktopError {
    fn from(err: fs01_physics::episode::EpisodeError) -> Self {
        Self::new(err.code, err.message)
    }
}

impl From<fs01_physics::replay::ReplayError> for DesktopError {
    fn from(err: fs01_physics::replay::ReplayError) -> Self {
        Self::new(err.code(), err.message())
    }
}

impl core::fmt::Display for DesktopError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}
