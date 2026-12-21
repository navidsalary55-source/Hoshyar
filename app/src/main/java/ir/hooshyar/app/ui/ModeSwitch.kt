package ir.hooshyar.app.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Chat
import androidx.compose.material.icons.rounded.Mic
import androidx.compose.material.icons.rounded.Videocam
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/** سه حالت گفتگو در یک نوار: متنی، صوتی، تصویری */
@Composable
fun ModeSwitch(selected: Int, onText: () -> Unit, onVoice: () -> Unit, onVideo: () -> Unit) {
    val c = MaterialTheme.colorScheme
    Surface(
        shape = RoundedCornerShape(22.dp), color = c.surfaceVariant, shadowElevation = 2.dp,
        modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp),
    ) {
        Row(Modifier.padding(5.dp), horizontalArrangement = Arrangement.spacedBy(5.dp)) {
            ModeItem(Modifier.weight(1f), Icons.Rounded.Chat, "متنی", selected == 0, onText)
            ModeItem(Modifier.weight(1f), Icons.Rounded.Mic, "صوتی", selected == 1, onVoice)
            ModeItem(Modifier.weight(1f), Icons.Rounded.Videocam, "تصویری", selected == 2, onVideo)
        }
    }
}

@Composable
private fun ModeItem(modifier: Modifier, icon: ImageVector, label: String, on: Boolean, onClick: () -> Unit) {
    val c = MaterialTheme.colorScheme
    Surface(
        onClick = onClick, modifier = modifier, shape = RoundedCornerShape(17.dp),
        color = if (on) c.primary else Color.Transparent,
    ) {
        Row(Modifier.padding(vertical = 10.dp), horizontalArrangement = Arrangement.Center, verticalAlignment = Alignment.CenterVertically) {
            Icon(icon, null, tint = if (on) Color.White else c.onSurfaceVariant, modifier = Modifier.padding(end = 6.dp).height(20.dp))
            Text(label, fontSize = 13.sp, color = if (on) Color.White else c.onSurfaceVariant)
        }
    }
}
