package dev.deepseek.remote.ui

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

private val Light = lightColorScheme(
    primary = Color(0xFF384989),
    onPrimary = Color.White,
    primaryContainer = Color(0xFFE6EAF9),
    onPrimaryContainer = Color(0xFF273664),
    secondary = Color(0xFF147668),
    onSecondary = Color.White,
    secondaryContainer = Color(0xFFD7F4ED),
    onSecondaryContainer = Color(0xFF12594E),
    tertiary = Color(0xFF895A20),
    tertiaryContainer = Color(0xFFFFEDD3),
    onTertiaryContainer = Color(0xFF6F4814),
    background = Color(0xFFF6F7FA),
    onBackground = Color(0xFF182033),
    surface = Color.White,
    onSurface = Color(0xFF18213B),
    surfaceVariant = Color(0xFFEBEEF4),
    onSurfaceVariant = Color(0xFF4E586C),
    surfaceContainerLowest = Color.White,
    surfaceContainerLow = Color(0xFFF8FAFF),
    surfaceContainer = Color(0xFFF0F3FC),
    surfaceContainerHigh = Color(0xFFE9EEF8),
    surfaceContainerHighest = Color(0xFFE4EAF6),
    outline = Color(0xFF79849E),
    outlineVariant = Color(0xFFDDE2EC),
    error = Color(0xFFAB374A),
    onError = Color.White,
    errorContainer = Color(0xFFFFE8EB),
    onErrorContainer = Color(0xFF7A273B),
    surfaceTint = Color.Transparent,
)

private val Dark = darkColorScheme(
    primary = Color(0xFFB9C9FF),
    onPrimary = Color(0xFF253765),
    primaryContainer = Color(0xFF2C3858),
    onPrimaryContainer = Color(0xFFE1E8FF),
    secondary = Color(0xFF76E0C8),
    onSecondary = Color(0xFF15382F),
    secondaryContainer = Color(0xFF183B35),
    onSecondaryContainer = Color(0xFF9DF0DD),
    tertiary = Color(0xFFF9CAA2),
    tertiaryContainer = Color(0xFF4F3927),
    onTertiaryContainer = Color(0xFFFFDBC0),
    background = Color(0xFF10141E),
    onBackground = Color(0xFFE8ECF8),
    surface = Color(0xFF1A202D),
    onSurface = Color(0xFFE8ECF8),
    surfaceVariant = Color(0xFF273144),
    onSurfaceVariant = Color(0xFFB8C3DB),
    surfaceContainerLowest = Color(0xFF131B2B),
    surfaceContainerLow = Color(0xFF171F30),
    surfaceContainer = Color(0xFF1D263A),
    surfaceContainerHigh = Color(0xFF263149),
    surfaceContainerHighest = Color(0xFF303C55),
    outline = Color(0xFF8894B1),
    outlineVariant = Color(0xFF37445D),
    error = Color(0xFFFFB3BD),
    onError = Color(0xFF641C2A),
    errorContainer = Color(0xFF522638),
    onErrorContainer = Color(0xFFFFCED6),
    surfaceTint = Color.Transparent,
)

private val defaultType = Typography()
private val RemoteTypography = defaultType.copy(
    headlineLarge = defaultType.headlineLarge.copy(fontWeight = FontWeight.SemiBold, letterSpacing = (-0.6).sp, lineHeight = 41.sp),
    headlineMedium = defaultType.headlineMedium.copy(fontWeight = FontWeight.Bold, letterSpacing = (-0.5).sp, lineHeight = 36.sp),
    headlineSmall = defaultType.headlineSmall.copy(fontWeight = FontWeight.SemiBold),
    titleLarge = defaultType.titleLarge.copy(fontWeight = FontWeight.SemiBold, lineHeight = 30.sp),
    titleMedium = defaultType.titleMedium.copy(fontWeight = FontWeight.SemiBold, lineHeight = 24.sp),
    titleSmall = defaultType.titleSmall.copy(fontWeight = FontWeight.SemiBold),
    bodyLarge = defaultType.bodyLarge.copy(lineHeight = 26.sp),
    bodyMedium = defaultType.bodyMedium.copy(lineHeight = 23.sp),
    bodySmall = defaultType.bodySmall.copy(lineHeight = 19.sp),
    labelMedium = defaultType.labelMedium.copy(fontWeight = FontWeight.SemiBold),
)

@Composable
internal fun PocketTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = if (isSystemInDarkTheme()) Dark else Light,
        typography = RemoteTypography,
        shapes = Shapes(
            extraSmall = RoundedCornerShape(8.dp),
            small = RoundedCornerShape(12.dp),
            medium = RoundedCornerShape(16.dp),
            large = RoundedCornerShape(18.dp),
            extraLarge = RoundedCornerShape(24.dp),
        ),
        content = content,
    )
}
