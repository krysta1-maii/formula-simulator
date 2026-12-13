use fs01_math::Scalar;

use crate::{
    curve::ExcitationFunctionsV1,
    driver::{DriverRegulatorMode, DriverRegulatorParams},
};

pub const GRAVITY: Scalar = 9.80665;
pub const DEG: Scalar = core::f64::consts::PI / 180.0;
pub const RAD: Scalar = 180.0 / core::f64::consts::PI;
pub const DESIGN_RIDE_HEIGHT_F: Scalar = 30.0;
pub const DESIGN_RIDE_HEIGHT_R: Scalar = 45.0;
pub const INBOARD_CARTRIDGE_MASS_KG: Scalar = 6.5;
pub const F1_2026_DEFAULT_FRONT_BOX_X: Scalar = 1.425;
pub const F1_2026_DEFAULT_REAR_BOX_X: Scalar = -1.46;
pub const F1_2026_DEFAULT_FRONT_BOX_Y: Scalar = 0.425;
pub const F1_2026_DEFAULT_REAR_BOX_Y: Scalar = 0.22;
pub const MIN_SURFACE_GRIP: Scalar = 0.05;
pub const DEFAULT_SURFACE_GRIP: Scalar = 1.75;
pub const AERO_BALANCE_PCT_CLAMP: (Scalar, Scalar) = (5.0, 95.0);
pub const STATIC_SPEED_KPH_EPS: Scalar = 1e-9;
pub const EFFECTIVE_ZERO_SPEED_KPH: Scalar = 0.1;
pub const STRAIGHT_LINE_LAT_G_EPS: Scalar = 1e-4;

macro_rules! string_enum {
    ($name:ident { $($variant:ident => $text:literal),+ $(,)? }) => {
        #[derive(Clone, Copy, Debug, Eq, PartialEq)]
        #[repr(u8)]
        #[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
        pub enum $name {
            $(#[cfg_attr(feature = "std", serde(rename = $text))] $variant),+
        }
        impl $name {
            pub const VARIANTS: &'static [Self] = &[$(Self::$variant),+];
            pub const fn as_str(self) -> &'static str {
                match self { $(Self::$variant => $text),+ }
            }
            #[allow(clippy::should_implement_trait)]
            pub fn from_str(value: &str) -> Option<Self> {
                match value { $($text => Some(Self::$variant),)+ _ => None }
            }
            #[must_use]
            pub fn parse_idx(value: &str) -> Option<usize> {
                Self::from_str(value).map(|v| v as usize)
            }
        }
    };
}

string_enum!(TireCompound { C1 => "C1", C3 => "C3", C5 => "C5", Inter => "Inter" });
string_enum!(ActuationMode { Pushrod => "pushrod", Pullrod => "pullrod" });
string_enum!(MotionClassification { Static => "static", Cruise => "cruise", Corner => "corner" });
string_enum!(DriverModeV1 {
    OpenLoopHold => "open_loop_hold",
    F1Benchmark => "f1_benchmark",
    Custom => "custom",
});

#[derive(Clone, Copy, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct DriverSpecV1 {
    pub mode: DriverModeV1,
    #[cfg_attr(feature = "std", serde(default))]
    pub params: DriverRegulatorParams,
}

impl DriverSpecV1 {
    #[must_use]
    pub const fn f1_2026_default() -> Self {
        Self {
            mode: DriverModeV1::OpenLoopHold,
            params: DriverRegulatorParams::f1_benchmark(),
        }
    }

    #[must_use]
    pub const fn to_regulator_mode(self) -> DriverRegulatorMode {
        match self.mode {
            DriverModeV1::OpenLoopHold => DriverRegulatorMode::OpenLoopHold,
            DriverModeV1::F1Benchmark => DriverRegulatorMode::F1Benchmark,
            DriverModeV1::Custom => DriverRegulatorMode::Custom(self.params),
        }
    }
}

impl Default for DriverSpecV1 {
    fn default() -> Self {
        Self::f1_2026_default()
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct InboardCartridgeSpecV1 {
    #[cfg_attr(feature = "std", serde(rename = "boxX"))]
    pub box_x: Scalar,
    #[cfg_attr(feature = "std", serde(rename = "boxY"))]
    pub box_y: Scalar,
    #[cfg_attr(feature = "std", serde(rename = "boxZ"))]
    pub box_z: Scalar,
    pub actuation_mode: ActuationMode,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct InboardCartridgeTemplateV1 {
    pub damper_inner_offset: [Scalar; 3],
    pub push_arm: [Scalar; 3],
    pub damper_arm: [Scalar; 3],
    pub arb_arm: [Scalar; 3],
    pub arb_bar_offset_xy: [Scalar; 2],
    pub arb_arm_length: Scalar,
    pub arb_arm_inset: Scalar,
    pub nominal_rocker_gain_rad_per_m: Scalar,
}

pub const fn inboard_cartridge_template(
    front: bool,
    mode: ActuationMode,
) -> InboardCartridgeTemplateV1 {
    match (front, mode) {
        (true, ActuationMode::Pushrod) => InboardCartridgeTemplateV1 {
            damper_inner_offset: [-0.385, -0.12, -0.024],
            push_arm: [-0.016, -0.023, 0.0],
            damper_arm: [0.0, -0.125, 0.0],
            arb_arm: [-0.034, 0.02, 0.0],
            arb_bar_offset_xy: [0.09, -0.016],
            arb_arm_length: 0.105,
            arb_arm_inset: 0.036,
            nominal_rocker_gain_rad_per_m: 9.696_061_088_773_147,
        },
        (true, ActuationMode::Pullrod) => InboardCartridgeTemplateV1 {
            damper_inner_offset: [-0.36, -0.11, -0.024],
            push_arm: [-0.025, 0.013, 0.0],
            damper_arm: [-0.034, -0.115, 0.0],
            arb_arm: [-0.034, -0.02, 0.0],
            arb_bar_offset_xy: [0.09, 0.016],
            arb_arm_length: 0.105,
            arb_arm_inset: 0.036,
            nominal_rocker_gain_rad_per_m: 9.630_034_051_598_227,
        },
        (false, ActuationMode::Pullrod) => InboardCartridgeTemplateV1 {
            damper_inner_offset: [0.28, 0.14, -0.03],
            push_arm: [-0.0268, -0.0085, 0.0],
            damper_arm: [-0.09, 0.026, 0.0],
            arb_arm: [0.036, 0.018, 0.0],
            arb_bar_offset_xy: [0.185, 0.006],
            arb_arm_length: 0.135,
            arb_arm_inset: 0.022,
            nominal_rocker_gain_rad_per_m: 9.762_066_502_439_653,
        },
        (false, ActuationMode::Pushrod) => InboardCartridgeTemplateV1 {
            damper_inner_offset: [0.28, -0.12, -0.03],
            push_arm: [-0.029, 0.021, 0.0],
            damper_arm: [0.052, 0.047, 0.0],
            arb_arm: [0.036, -0.018, 0.0],
            arb_bar_offset_xy: [0.185, -0.006],
            arb_arm_length: 0.135,
            arb_arm_inset: 0.022,
            nominal_rocker_gain_rad_per_m: 7.831_397_168_646_962,
        },
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct AxleMechanismSpecV1 {
    pub lower_front_inner: [Scalar; 3],
    pub lower_rear_inner: [Scalar; 3],
    pub upper_front_inner: [Scalar; 3],
    pub upper_rear_inner: [Scalar; 3],
    pub tie_rod_inner: [Scalar; 3],
    pub lower_front_len: Scalar,
    pub lower_rear_len: Scalar,
    pub upper_front_len: Scalar,
    pub upper_rear_len: Scalar,
    pub tie_rod_len: Scalar,
    pub lower_ball_joint: [Scalar; 3],
    pub upper_ball_joint: [Scalar; 3],
    pub tie_rod_ball_joint: [Scalar; 3],
    pub rod_outer_mount: [Scalar; 3],
    pub rod_length: Scalar,
    pub cartridge: InboardCartridgeSpecV1,
}

impl AxleMechanismSpecV1 {
    #[allow(clippy::approx_constant)]
    pub const fn f1_2026_front() -> Self {
        Self {
            lower_front_inner: [1.94, 0.266, 0.106],
            lower_rear_inner: [1.4, 0.274, 0.132],
            upper_front_inner: [1.8, 0.386, 0.12],
            upper_rear_inner: [1.38, 0.362, 0.156],
            tie_rod_inner: [1.58, 0.318, 0.092],
            lower_front_len: 0.647_358_654_493_304_3,
            lower_rear_len: 0.663_029_992_140_270_9,
            upper_front_len: 0.608_994_789_091_828_7,
            upper_rear_len: 0.651_448_065_378_478,
            tie_rod_len: 0.603_993_220_392_094_2,
            lower_ball_joint: [0.015, -0.215, -0.105],
            upper_ball_joint: [-0.01, 0.215, -0.105],
            tie_rod_ball_joint: [-0.102, -0.0105, -0.105],
            rod_outer_mount: [0.02, -0.175, -0.097],
            rod_length: 0.707_336_843_171_960_2,
            cartridge: InboardCartridgeSpecV1 {
                box_x: 1.425,
                box_y: F1_2026_DEFAULT_FRONT_BOX_Y,
                box_z: 0.112,
                actuation_mode: ActuationMode::Pushrod,
            },
        }
    }

    pub const fn f1_2026_rear() -> Self {
        Self {
            lower_front_inner: [-1.44, 0.18, 0.104],
            lower_rear_inner: [-1.715, 0.205, 0.088],
            upper_front_inner: [-1.5, 0.348, 0.102],
            upper_rear_inner: [-1.88, 0.362, 0.084],
            tie_rod_inner: [-1.64, 0.262, 0.102],
            lower_front_len: 0.602_625_077_495_005_4,
            lower_rear_len: 0.569_696_081_192_247_5,
            upper_front_len: 0.624_307_703_346_150_4,
            upper_rear_len: 0.623_318_574_451_641,
            tie_rod_len: 0.550_270_568_695_5,
            lower_ball_joint: [0.015, -0.215, -0.105],
            upper_ball_joint: [-0.01, 0.215, -0.105],
            tie_rod_ball_joint: [0.065, -0.0505, -0.105],
            rod_outer_mount: [0.0, 0.212, -0.08],
            rod_length: 0.728_755_311_443_919_9,
            cartridge: InboardCartridgeSpecV1 {
                box_x: -1.46,
                box_y: F1_2026_DEFAULT_REAR_BOX_Y,
                box_z: 0.072,
                actuation_mode: ActuationMode::Pullrod,
            },
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct VehicleSpecV1 {
    pub dry_mass: Scalar,
    pub inertia_scale: Scalar,
    pub wheel_radius: Scalar,
    pub tire_width_f: Scalar,
    pub tire_width_r: Scalar,
    pub max_drive_torque: Scalar,
    pub max_brake_torque: Scalar,
    #[cfg_attr(feature = "std", serde(rename = "aeroRefClA"))]
    pub aero_ref_cl_a: Scalar,
    #[cfg_attr(feature = "std", serde(rename = "aeroRefCdA"))]
    pub aero_ref_cd_a: Scalar,
    pub front_suspension: AxleMechanismSpecV1,
    pub rear_suspension: AxleMechanismSpecV1,
}

impl VehicleSpecV1 {
    pub const fn f1_2026_default() -> Self {
        Self {
            dry_mass: 798.0,
            inertia_scale: 1.0,
            wheel_radius: 0.355,
            tire_width_f: 0.28,
            tire_width_r: 0.375,
            max_drive_torque: 4200.0,
            max_brake_torque: 14000.0,
            aero_ref_cl_a: 3.6,
            aero_ref_cd_a: 1.1,
            front_suspension: AxleMechanismSpecV1::f1_2026_front(),
            rear_suspension: AxleMechanismSpecV1::f1_2026_rear(),
        }
    }
}

impl Default for VehicleSpecV1 {
    fn default() -> Self {
        Self::f1_2026_default()
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct SetupV1 {
    pub fuel_mass: Scalar,
    pub front_weight_pct: Scalar,
    pub cg_height: Scalar,
    pub cg_lateral: Scalar,
    #[cfg_attr(feature = "std", serde(rename = "torsionRateF"))]
    pub torsion_rate_f: Scalar,
    #[cfg_attr(feature = "std", serde(rename = "torsionRateR"))]
    pub torsion_rate_r: Scalar,
    #[cfg_attr(feature = "std", serde(rename = "damperRateF"))]
    pub damper_rate_f: Scalar,
    #[cfg_attr(feature = "std", serde(rename = "damperRateR"))]
    pub damper_rate_r: Scalar,
    #[cfg_attr(feature = "std", serde(rename = "arbRateF"))]
    pub arb_rate_f: Scalar,
    #[cfg_attr(feature = "std", serde(rename = "arbRateR"))]
    pub arb_rate_r: Scalar,
    #[cfg_attr(feature = "std", serde(rename = "bumpStopGapF"))]
    pub bump_stop_gap_f: Scalar,
    #[cfg_attr(feature = "std", serde(rename = "bumpStopGapR"))]
    pub bump_stop_gap_r: Scalar,
    #[cfg_attr(feature = "std", serde(rename = "rodLengthDeltaMmF"))]
    pub rod_length_delta_mm_f: Scalar,
    #[cfg_attr(feature = "std", serde(rename = "rodLengthDeltaMmR"))]
    pub rod_length_delta_mm_r: Scalar,
    #[cfg_attr(feature = "std", serde(rename = "tieRodDeltaMmF"))]
    pub tie_rod_delta_mm_f: Scalar,
    #[cfg_attr(feature = "std", serde(rename = "tieRodDeltaMmR"))]
    pub tie_rod_delta_mm_r: Scalar,
    #[cfg_attr(feature = "std", serde(rename = "camberShimDegF"))]
    pub camber_shim_deg_f: Scalar,
    #[cfg_attr(feature = "std", serde(rename = "camberShimDegR"))]
    pub camber_shim_deg_r: Scalar,
    pub tire_compound: TireCompound,
    pub brake_bias: Scalar,
    pub aero_level: Scalar,
    pub aero_balance: Scalar,
}

impl SetupV1 {
    pub const fn f1_2026_default() -> Self {
        Self {
            fuel_mass: 0.0,
            front_weight_pct: 45.5,
            cg_height: 0.3,
            cg_lateral: 0.0,
            torsion_rate_f: 1_453.944_809_999_386_3,
            torsion_rate_r: 1_732.251_503_009_199,
            damper_rate_f: 2_412.170_936_116_127_5,
            damper_rate_r: 17_963.410_389_863_555,
            arb_rate_f: 446.743_864_191_303_1,
            arb_rate_r: 566.643_966_080_054_7,
            bump_stop_gap_f: 50.0,
            bump_stop_gap_r: 55.0,
            rod_length_delta_mm_f: 0.0,
            rod_length_delta_mm_r: 0.0,
            tie_rod_delta_mm_f: 0.0,
            tie_rod_delta_mm_r: 0.0,
            camber_shim_deg_f: 0.0,
            camber_shim_deg_r: 0.0,
            tire_compound: TireCompound::C3,
            brake_bias: 56.0,
            aero_level: 65.0,
            aero_balance: 44.0,
        }
    }
}

impl Default for SetupV1 {
    fn default() -> Self {
        Self::f1_2026_default()
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct BoundaryConditionV1 {
    pub speed_kph: Scalar,
    pub target_lat_g: Scalar,
    pub slope_deg: Scalar,
    pub bank_deg: Scalar,
    pub surface_grip: Scalar,
    pub speed_hold: bool,
}

impl BoundaryConditionV1 {
    pub const fn f1_2026_default() -> Self {
        Self {
            speed_kph: 0.0,
            target_lat_g: 0.0,
            slope_deg: 0.0,
            bank_deg: 0.0,
            surface_grip: DEFAULT_SURFACE_GRIP,
            speed_hold: false,
        }
    }

    #[must_use]
    pub const fn normalized(self) -> Self {
        if self.speed_kph >= 0.0 && self.speed_kph <= STATIC_SPEED_KPH_EPS {
            Self {
                speed_kph: 0.0,
                target_lat_g: 0.0,
                slope_deg: self.slope_deg,
                bank_deg: self.bank_deg,
                surface_grip: self.surface_grip,
                speed_hold: false,
            }
        } else {
            self
        }
    }

    #[must_use]
    pub fn classification(&self) -> MotionClassification {
        if !self.speed_kph.is_finite() || self.speed_kph <= STATIC_SPEED_KPH_EPS {
            MotionClassification::Static
        } else if !self.target_lat_g.is_finite()
            || self.target_lat_g.abs() <= STRAIGHT_LINE_LAT_G_EPS
        {
            MotionClassification::Cruise
        } else {
            MotionClassification::Corner
        }
    }
}

impl Default for BoundaryConditionV1 {
    fn default() -> Self {
        Self::f1_2026_default()
    }
}

#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct PhysicsInputV1 {
    pub vehicle: VehicleSpecV1,
    pub setup: SetupV1,
    pub boundary: BoundaryConditionV1,
    pub excitation: Option<ExcitationFunctionsV1>,
    #[cfg_attr(feature = "std", serde(default))]
    pub driver: DriverSpecV1,
}

impl PhysicsInputV1 {
    #[must_use]
    pub fn f1_2026_default() -> Self {
        Self {
            vehicle: VehicleSpecV1::f1_2026_default(),
            setup: SetupV1::f1_2026_default(),
            boundary: BoundaryConditionV1::f1_2026_default(),
            excitation: None,
            driver: DriverSpecV1::f1_2026_default(),
        }
    }

    #[must_use]
    pub fn total_mass(&self) -> Scalar {
        self.vehicle.dry_mass + self.setup.fuel_mass
    }

    #[must_use]
    pub fn effective_cg_height(&self) -> Scalar {
        let total_mass = self.total_mass();
        let d_front = self.vehicle.front_suspension.cartridge.box_y - F1_2026_DEFAULT_FRONT_BOX_Y;
        let d_rear = self.vehicle.rear_suspension.cartridge.box_y - F1_2026_DEFAULT_REAR_BOX_Y;
        if total_mass.is_finite() && total_mass > 1e-6 && (d_front != 0.0 || d_rear != 0.0) {
            self.setup.cg_height + (INBOARD_CARTRIDGE_MASS_KG / total_mass) * (d_front + d_rear)
        } else {
            self.setup.cg_height
        }
    }

    #[must_use]
    pub fn effective_cg_x_delta(&self) -> Scalar {
        let total_mass = self.total_mass();
        let d_front = self.vehicle.front_suspension.cartridge.box_x - F1_2026_DEFAULT_FRONT_BOX_X;
        let d_rear = self.vehicle.rear_suspension.cartridge.box_x - F1_2026_DEFAULT_REAR_BOX_X;
        if total_mass.is_finite() && total_mass > 1e-6 && (d_front != 0.0 || d_rear != 0.0) {
            (INBOARD_CARTRIDGE_MASS_KG / total_mass) * (d_front + d_rear)
        } else {
            0.0
        }
    }
}

impl Default for PhysicsInputV1 {
    fn default() -> Self {
        Self::f1_2026_default()
    }
}
