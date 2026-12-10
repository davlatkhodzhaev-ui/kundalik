package uz.madrasa.kundalik;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.Settings;

/**
 * Opens this app's own notification settings, then closes itself.
 * The page calls it with intent://notif#Intent;scheme=uzmadrasakundalik;package=uz.madrasa.kundalik;end
 * when a parent has refused notifications (Android then no longer shows its own question).
 * It reads nothing from the link and can only open this app's settings screen.
 */
public class NotificationSettingsActivity extends Activity {
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        Intent details = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", getPackageName(), null));
        Intent target = details;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            target = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName());
        }
        try {
            startActivity(target);
        } catch (Exception e) {
            try { startActivity(details); } catch (Exception ignored) { /* nothing more to try */ }
        }
        finish();
    }
}
