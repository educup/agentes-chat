package chat.agentes.pushfaces

import android.content.Context
import expo.modules.notifications.notifications.model.NotificationBehaviorRecord
import expo.modules.notifications.notifications.model.triggers.FirebaseNotificationTrigger
import expo.modules.notifications.service.NotificationsService
import expo.modules.notifications.service.delegates.ExpoPresentationDelegate
import expo.modules.notifications.service.interfaces.PresentationDelegate
import expo.modules.notifications.notifications.model.Notification as ExpoNotification

/**
 * expo-notifications' receiver with one change (ADR 0071, addendum of 2026-12-10): a push from someone is presented
 * as their conversation, with their face (`Conversations`). Declared in this module's manifest ahead of expo's own by
 * its intent filter's priority, so expo-notifications sends its work here; everything else (taps, buttons, categories,
 * scheduling, dismissing) is expo's, unchanged.
 */
class FacesNotificationsService : NotificationsService() {
  override fun getPresentationDelegate(context: Context): PresentationDelegate = FacesPresentationDelegate(context)
}

internal class FacesPresentationDelegate(context: Context) : ExpoPresentationDelegate(context) {
  override suspend fun createNotification(
    notification: ExpoNotification,
    notificationBehavior: NotificationBehaviorRecord?,
  ): android.app.Notification {
    val built = super.createNotification(notification, notificationBehavior)
    val trigger = notification.notificationRequest.trigger as? FirebaseNotificationTrigger ?: return built
    val from = Sender.of(trigger.remoteMessage) ?: return built
    // A face is never worth the push: anything that fails leaves expo's notification as it was.
    return runCatching { Conversations.dress(context, built, from, System.currentTimeMillis()) }.getOrDefault(built)
  }
}
