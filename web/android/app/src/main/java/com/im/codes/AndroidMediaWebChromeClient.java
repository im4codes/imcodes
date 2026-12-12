package com.im.codes;

import android.Manifest;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.provider.MediaStore;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebView;

import androidx.activity.result.ActivityResult;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.annotation.RequiresApi;
import androidx.core.content.ContextCompat;

import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeWebChromeClient;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/**
 * Extends Capacitor's BridgeWebChromeClient to route non-capture visual media requests
 * (image/*, video/*) on Android 13+ directly to the native System Photo Picker
 * (MediaStore.ACTION_PICK_IMAGES) instead of DocumentsUI, while delegating camera capture
 * and general file selection back to BridgeWebChromeClient.
 */
public class AndroidMediaWebChromeClient extends BridgeWebChromeClient {

    enum MediaKind {
        NONE,
        IMAGE_ONLY,
        VIDEO_ONLY,
        IMAGE_AND_VIDEO,
    }

    private final Bridge bridge;
    private final ActivityResultLauncher<Intent> photoPickerLauncher;
    private ValueCallback<Uri[]> pendingPhotoPickerCallback;

    public AndroidMediaWebChromeClient(Bridge bridge) {
        super(bridge);
        this.bridge = bridge;
        this.photoPickerLauncher = bridge.registerForActivityResult(
            new ActivityResultContracts.StartActivityForResult(),
            this::handlePhotoPickerResult
        );
    }

    @Override
    public void onPermissionRequest(final PermissionRequest request) {
        if (request == null) return;
        String[] resources = request.getResources();
        if (resources != null && resources.length == 1
                && PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(resources[0])
                && bridge != null && bridge.getActivity() != null
                && ContextCompat.checkSelfPermission(bridge.getActivity(), Manifest.permission.CAMERA)
                    == PackageManager.PERMISSION_GRANTED) {
            request.grant(resources);
            return;
        }
        super.onPermissionRequest(request);
    }

    @Override
    public boolean onShowFileChooser(
        WebView webView,
        ValueCallback<Uri[]> filePathCallback,
        FileChooserParams fileChooserParams
    ) {
        if (fileChooserParams != null
                && !fileChooserParams.isCaptureEnabled()
                && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            MediaKind mediaKind = classifyVisualMediaOnly(fileChooserParams.getAcceptTypes());
            if (mediaKind != MediaKind.NONE
                    && launchSystemPhotoPicker(filePathCallback, fileChooserParams, mediaKind)) {
                return true;
            }
        }
        return super.onShowFileChooser(webView, filePathCallback, fileChooserParams);
    }

    @RequiresApi(api = Build.VERSION_CODES.TIRAMISU)
    private boolean launchSystemPhotoPicker(
        ValueCallback<Uri[]> filePathCallback,
        FileChooserParams fileChooserParams,
        MediaKind mediaKind
    ) {
        Intent pickIntent = new Intent(MediaStore.ACTION_PICK_IMAGES);
        if (mediaKind == MediaKind.IMAGE_ONLY) {
            pickIntent.setType("image/*");
        } else if (mediaKind == MediaKind.VIDEO_ONLY) {
            pickIntent.setType("video/*");
        }
        if (fileChooserParams.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE) {
            int maxLimit = MediaStore.getPickImagesMaxLimit();
            if (maxLimit > 1) {
                pickIntent.putExtra(MediaStore.EXTRA_PICK_IMAGES_MAX, maxLimit);
            }
        }

        ValueCallback<Uri[]> previousCallback = pendingPhotoPickerCallback;
        pendingPhotoPickerCallback = null;
        if (previousCallback != null) {
            previousCallback.onReceiveValue(null);
        }

        pendingPhotoPickerCallback = filePathCallback;
        try {
            photoPickerLauncher.launch(pickIntent);
            return true;
        } catch (ActivityNotFoundException | SecurityException | IllegalArgumentException ex) {
            pendingPhotoPickerCallback = null;
            return false;
        }
    }

    private void handlePhotoPickerResult(ActivityResult result) {
        ValueCallback<Uri[]> callback = pendingPhotoPickerCallback;
        pendingPhotoPickerCallback = null;
        if (callback == null) {
            return;
        }
        Uri[] uris = null;
        try {
            if (result.getResultCode() == Activity.RESULT_OK) {
                Intent data = result.getData();
                if (data != null) {
                    ClipData clipData = data.getClipData();
                    if (clipData != null && clipData.getItemCount() > 0) {
                        List<Uri> collected = new ArrayList<>();
                        for (int i = 0; i < clipData.getItemCount(); i++) {
                            Uri itemUri = clipData.getItemAt(i).getUri();
                            if (itemUri != null) {
                                collected.add(itemUri);
                            }
                        }
                        if (!collected.isEmpty()) {
                            uris = collected.toArray(new Uri[0]);
                        }
                    } else if (data.getData() != null) {
                        uris = new Uri[] { data.getData() };
                    }
                }
            }
        } finally {
            callback.onReceiveValue(uris);
        }
    }

    static MediaKind classifyVisualMediaOnly(String[] rawAcceptTypes) {
        if (rawAcceptTypes == null || rawAcceptTypes.length == 0) {
            return MediaKind.NONE;
        }
        boolean hasImage = false;
        boolean hasVideo = false;
        for (String entry : rawAcceptTypes) {
            if (entry == null) {
                continue;
            }
            for (String part : entry.split(",")) {
                String token = part.trim().toLowerCase(Locale.ROOT);
                if (token.isEmpty()) {
                    continue;
                }
                if (token.startsWith("image/")) {
                    hasImage = true;
                } else if (token.startsWith("video/")) {
                    hasVideo = true;
                } else {
                    return MediaKind.NONE;
                }
            }
        }
        if (hasImage && hasVideo) {
            return MediaKind.IMAGE_AND_VIDEO;
        }
        if (hasImage) {
            return MediaKind.IMAGE_ONLY;
        }
        if (hasVideo) {
            return MediaKind.VIDEO_ONLY;
        }
        return MediaKind.NONE;
    }
}
