package ao.mobile.chatscroll

import android.view.View
import android.view.ViewGroup
import android.widget.ScrollView
import com.facebook.react.bridge.ReactContext
import com.facebook.react.uimanager.UIManagerHelper
import com.facebook.react.uimanager.common.UIManagerType
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class ChatScrollModule : Module() {
  // By the view tag JS asked to follow, so the same list is never listened to twice.
  private val follows = HashMap<Int, ChatFollow>()

  override fun definition() = ModuleDefinition {
    Name("AOChatScroll")

    AsyncFunction("setFollowing") { viewTag: Int, following: Boolean, glides: Boolean ->
      setFollowing(viewTag, following, glides)
    }.runOnQueue(Queues.MAIN)

    OnDestroy {
      follows.values.forEach { it.stop() }
      follows.clear()
    }
  }

  private fun setFollowing(viewTag: Int, following: Boolean, glides: Boolean) {
    if (!following) {
      follows.remove(viewTag)?.stop()
      return
    }
    follows[viewTag]?.let {
      it.glides = glides
      return
    }
    val context = appContext.reactContext as? ReactContext ?: return
    val uiManager = UIManagerHelper.getUIManager(context, UIManagerType.FABRIC) ?: return
    // The list may already be gone (the chat closed while the call crossed over).
    val view = runCatching { uiManager.resolveView(viewTag) }.getOrNull() ?: return
    val scrollView = findScrollView(view) ?: return
    follows[viewTag] = ChatFollow(scrollView, uiManager).also {
      it.glides = glides
      it.start()
    }
  }

  // The tag can name a wrapper around the scroll view (keyboard-controller's decorator).
  private fun findScrollView(view: View): ScrollView? {
    if (view is ScrollView) return view
    if (view !is ViewGroup) return null
    for (index in 0 until view.childCount) {
      findScrollView(view.getChildAt(index))?.let { return it }
    }
    return null
  }
}
