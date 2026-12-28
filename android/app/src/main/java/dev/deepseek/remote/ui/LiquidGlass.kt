package dev.deepseek.remote.ui

import android.graphics.RuntimeShader
import android.os.Build
import androidx.annotation.RequiresApi
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ArrowUpward
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.*
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.layer.GraphicsLayer
import androidx.compose.ui.graphics.layer.drawLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInWindow
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.deepseek.remote.R

// Record only the diffuse lighting. Text, credentials and conversations are never
// part of the sampled layer and remain crisp, including on older Android versions.
private val LocalLight = staticCompositionLocalOf<GraphicsLayer?> { null }

@Composable
internal fun GlassScene(content: @Composable BoxScope.() -> Unit) {
    val layer = rememberGraphicsLayer()
    val colors = MaterialTheme.colorScheme
    val dark = colors.background.luminance() < .5f
    CompositionLocalProvider(LocalLight provides layer, LocalContentColor provides colors.onBackground) {
        Box(Modifier.fillMaxSize().drawWithCache {
            val scale = size.minDimension
            fun light(x: Float, y: Float, radius: Float, color: Color) = Brush.radialGradient(
                listOf(color, color.copy(alpha = 0f)), Offset(size.width * x, size.height * y), scale * radius,
            )
            val sky = light(.03f, .04f, .98f, if (dark) Color(0x46395077) else Color(0xB7D5E7FF))
            val iris = light(1f, .33f, .75f, if (dark) Color(0x2B66538A) else Color(0x80EDE4FF))
            val pool = light(.15f, 1.07f, .84f, if (dark) Color(0x3835606B) else Color(0xB4CBF1F4))
            val dusk = light(1f, .98f, .68f, if (dark) Color(0x39365078) else Color(0xAAE1E2FF))
            layer.record {
                drawRect(colors.background)
                drawRect(sky)
                drawRect(iris)
                drawRect(pool)
                drawRect(dusk)
            }
            onDrawWithContent {
                drawLayer(layer)
                drawContent()
            }
        }, content = content)
    }
}

// Refract the ambient layer near the curved edge, with a narrow specular rim.
// The color wash and edge highlights are also rendered without AGSL on API 26–32.
@RequiresApi(33)
private class GlassLens {
    private val lens = RuntimeShader("""
        uniform shader backdrop;
        uniform float2 bounds;
        uniform float radius;
        half4 main(float2 point) {
            float2 p = point - bounds * 0.5;
            float2 q = abs(p) - bounds * 0.5 + radius;
            float2 corner = max(q, float2(0.0));
            float distance = length(corner) + min(max(q.x, q.y), 0.0) - radius;
            float2 n = sign(p) * (length(corner) > 0.01 ? normalize(corner) :
                (q.x > q.y ? float2(1.0, 0.0) : float2(0.0, 1.0)));
            float edge = smoothstep(-radius * 0.84, 0.0, distance);
            float light = max(dot(n, float2(-0.54, -0.84)), 0.0);
            half4 sampleColor = backdrop.eval(point - n * edge * radius * 0.60);
            return half4(sampleColor.rgb + half3(light * edge * edge * 0.21), sampleColor.a);
        }
    """.trimIndent())

    fun effect(width: Float, height: Float, radius: Float): RenderEffect {
        lens.setFloatUniform("bounds", width, height)
        lens.setFloatUniform("radius", radius)
        return android.graphics.RenderEffect.createRuntimeShaderEffect(lens, "backdrop").asComposeRenderEffect()
    }
}

@Composable
internal fun GlassPanel(
    modifier: Modifier = Modifier,
    shape: Shape = RoundedCornerShape(28.dp),
    content: @Composable BoxScope.() -> Unit,
) {
    val layer = LocalLight.current
    val dark = MaterialTheme.colorScheme.background.luminance() < .5f
    val tint = if (dark) Color(0xFF292C32) else Color.White
    val shadow = if (dark) Color.Black else Color(0xFF556687)
    val wash = Brush.linearGradient(
        listOf(tint.copy(alpha = .76f), tint.copy(alpha = .49f), tint.copy(alpha = .69f)),
    )
    val highlight = Color.White.copy(alpha = if (dark) .34f else .98f)
    val rim = Brush.linearGradient(
        listOf(highlight, highlight.copy(alpha = .10f), shadow.copy(alpha = .09f), highlight.copy(alpha = .63f)),
    )
    Box(modifier.shadow(7.dp, shape, ambientColor = shadow, spotColor = shadow.copy(alpha = .50f))
        .clip(shape).border(1.dp, rim, shape)) {
        if (layer != null) {
            val layoutDirection = LocalLayoutDirection.current
            val origin = remember { mutableStateOf(Offset.Zero) }
            val lens = remember { if (Build.VERSION.SDK_INT >= 33) GlassLens() else null }
            Spacer(
                Modifier.matchParentSize().onGloballyPositioned { origin.value = it.positionInWindow() }
                    .graphicsLayer {
                        if (Build.VERSION.SDK_INT >= 33 && lens != null && size.minDimension > 0) {
                            val round = shape.createOutline(size, layoutDirection, this) as? Outline.Rounded
                            val radius = round?.roundRect?.topLeftCornerRadius?.x ?: size.minDimension / 2
                            renderEffect = lens.effect(size.width, size.height, radius.coerceAtLeast(1f))
                        }
                    }.drawWithContent {
                        val offset = origin.value
                        translate(-offset.x, -offset.y) { drawLayer(layer) }
                    },
            )
        }
        Spacer(Modifier.matchParentSize().background(wash))
        content()
    }
}

@Composable
internal fun GlassIconButton(
    icon: ImageVector,
    description: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
) {
    val source = remember { MutableInteractionSource() }
    val pressed by source.collectIsPressedAsState()
    val scale by animateFloatAsState(if (pressed) .90f else 1f, label = "press")
    GlassPanel(modifier.size(48.dp).graphicsLayer { scaleX = scale; scaleY = scale }, CircleShape) {
        IconButton(onClick, enabled = enabled, interactionSource = source) {
            Icon(icon, description, Modifier.size(23.dp))
        }
    }
}

@Composable
internal fun GlassMark(modifier: Modifier = Modifier) {
    Box(modifier, contentAlignment = Alignment.Center) {
        Canvas(Modifier.fillMaxSize()) {
            val r = size.minDimension / 2
            val shine = center - Offset(.38f * r, .58f * r)
            drawCircle(Brush.linearGradient(
                listOf(Color(0xFF8EECFF), Color(0xFF3578E9), Color(0xFF655EE7), Color(0xFFD7BDFF)),
            ))
            drawCircle(Brush.radialGradient(
                listOf(Color(0x0CFFFFFF), Color(0x40372EC6), Color(0x0072D8FF), Color(0xB5CAFFFF)),
                center + Offset(0f, -.12f * r), radius = r * 1.08f,
            ))
            drawCircle(Brush.radialGradient(listOf(Color(0xD6FFFFFF), Color.Transparent), shine, r * .78f))
            drawCircle(Brush.linearGradient(listOf(Color.White, Color.Transparent, Color(0x96E4FDFF))),
                radius = r * .975f, style = Stroke(r * .05f))
            drawArc(Color(0xBDFFFFFF), 210f, 75f, false,
                topLeft = Offset(.125f * r, .125f * r), size = size * .875f, style = Stroke(r * .022f, cap = StrokeCap.Round))
        }
        Icon(painterResource(R.drawable.ic_launcher_monochrome), null, Modifier.fillMaxSize(), tint = Color.White)
    }
}

@Composable
internal fun ChatComposer(
    value: String,
    onValueChange: (String) -> Unit,
    onSend: () -> Unit,
    enabled: Boolean,
    busy: Boolean,
    placeholder: String,
    modifier: Modifier = Modifier,
    editable: Boolean = true,
) {
    val colors = MaterialTheme.colorScheme
    GlassPanel(modifier.fillMaxWidth(), RoundedCornerShape(32.dp)) {
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 7.dp, vertical = 6.dp),
            verticalAlignment = Alignment.Bottom,
        ) {
            Spacer(Modifier.width(12.dp))
            BasicTextField(
                value = value, onValueChange = onValueChange,
                readOnly = busy || !editable,
                modifier = Modifier.weight(1f).heightIn(min = 48.dp).padding(horizontal = 4.dp),
                textStyle = MaterialTheme.typography.bodyLarge.copy(color = colors.onSurface),
                maxLines = 5, cursorBrush = SolidColor(colors.primary),
                decorationBox = { field ->
                    Box(Modifier.padding(vertical = 11.dp), contentAlignment = Alignment.CenterStart) {
                        if (value.isEmpty()) Text(placeholder, color = colors.onSurfaceVariant,
                            style = MaterialTheme.typography.bodyLarge, maxLines = 1,
                            overflow = TextOverflow.Ellipsis)
                        field()
                    }
                },
            )
            FilledIconButton(onClick = onSend, enabled = enabled && !busy && value.isNotBlank()) {
                if (busy) CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp, color = colors.onSurfaceVariant)
                else Icon(Icons.Outlined.ArrowUpward, "发送消息", Modifier.size(23.dp))
            }
        }
    }
}
