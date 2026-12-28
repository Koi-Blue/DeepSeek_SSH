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
    primary = Color(0xFF18191B), onPrimary = Color.White,
    primaryContainer = Color(0xFFE5E9EF), onPrimaryContainer = Color(0xFF1A1C20),
    secondary = Color(0xFF00785D), onSecondary = Color.White,
    secondaryContainer = Color(0xFFDDF6EB), onSecondaryContainer = Color(0xFF005141),
    tertiary = Color(0xFF91520F), onTertiary = Color.White,
    tertiaryContainer = Color(0xFFFFEACF), onTertiaryContainer = Color(0xFF633706),
    background = Color(0xFFF9FAFC), onBackground = Color(0xFF18191B),
    surface = Color.White, onSurface = Color(0xFF18191B),
    surfaceVariant = Color(0xFFEBEDF1), onSurfaceVariant = Color(0xFF595F68),
    surfaceContainerLowest = Color.White, surfaceContainerLow = Color(0xFFF6F7F9),
    surfaceContainer = Color(0xFFF0F2F5), surfaceContainerHigh = Color(0xFFECEFF2),
    surfaceContainerHighest = Color(0xFFE4E8EE),
    outline = Color(0xFF747A82), outlineVariant = Color(0xFFDDE0E5),
    error = Color(0xFFB12732), onError = Color.White,
    errorContainer = Color(0xFFFFE9E8), onErrorContainer = Color(0xFF8C1F26),
    surfaceTint = Color.Transparent,
)

private val Dark = darkColorScheme(
    primary = Color(0xFFF6F7F9), onPrimary = Color(0xFF101113),
    primaryContainer = Color(0xFF33363C), onPrimaryContainer = Color(0xFFF6F7F9),
    secondary = Color(0xFF68DFB8), onSecondary = Color(0xFF0C352B),
    secondaryContainer = Color(0xFF14382E), onSecondaryContainer = Color(0xFFB8F8D9),
    tertiary = Color(0xFFFFCA89), onTertiary = Color(0xFF43270B),
    tertiaryContainer = Color(0xFF4B341F), onTertiaryContainer = Color(0xFFFFDEB7),
    background = Color(0xFF101113), onBackground = Color(0xFFF1F2F5),
    surface = Color(0xFF1D1E21), onSurface = Color(0xFFF1F2F5),
    surfaceVariant = Color(0xFF303236), onSurfaceVariant = Color(0xFFBDC1CA),
    surfaceContainerLowest = Color(0xFF111214), surfaceContainerLow = Color(0xFF191A1C),
    surfaceContainer = Color(0xFF212326), surfaceContainerHigh = Color(0xFF2C2E32),
    surfaceContainerHighest = Color(0xFF36383E),
    outline = Color(0xFF9499A2), outlineVariant = Color(0xFF3A3E44),
    error = Color(0xFFFFB3B6), onError = Color(0xFF641C22),
    errorContainer = Color(0xFF502328), onErrorContainer = Color(0xFFFFDFE1),
    surfaceTint = Color.Transparent,
)

private val defaultType = Typography()
private val RemoteTypography = defaultType.copy(
    headlineLarge = defaultType.headlineLarge.copy(fontWeight = FontWeight.SemiBold, letterSpacing = (-0.6).sp, lineHeight = 41.sp),
    headlineMedium = defaultType.headlineMedium.copy(fontWeight = FontWeight.SemiBold, letterSpacing = (-0.5).sp, lineHeight = 36.sp),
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
            large = RoundedCornerShape(22.dp),
            extraLarge = RoundedCornerShape(28.dp),
        ),
        content = content,
    )
}
