package com.myy114.xarchive;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.HashMap;
import java.util.Map;
import java.util.UUID;

/**
 * 把网页里分块传过来的字节写成系统相册 / 下载目录里的真实文件。
 * 视频动辄几十 MB，不能整段 base64 塞进一个 JS 字符串。
 */
@CapacitorPlugin(name = "MediaSaver")
public class MediaSaverPlugin extends Plugin {

    private final Map<String, File> tasks = new HashMap<>();

    @PluginMethod
    public void begin(PluginCall call) {
        String filename = call.getString("filename", "x-archive-" + System.currentTimeMillis());
        File dir = new File(getContext().getCacheDir(), "media-saver");
        if (!dir.exists() && !dir.mkdirs()) {
            call.reject("无法创建临时目录");
            return;
        }
        String id = UUID.randomUUID().toString();
        File part = new File(dir, id + ".part");
        try {
            if (!part.createNewFile()) {
                call.reject("无法创建临时文件");
                return;
            }
        } catch (IOException e) {
            call.reject("无法创建临时文件：" + e.getMessage());
            return;
        }
        tasks.put(id, part);
        JSObject ret = new JSObject();
        ret.put("id", id);
        ret.put("filename", filename);
        call.resolve(ret);
    }

    @PluginMethod
    public void append(PluginCall call) {
        String id = call.getString("id");
        String data = call.getString("data");
        File part = id == null ? null : tasks.get(id);
        if (part == null) {
            call.reject("保存任务不存在");
            return;
        }
        if (data == null || data.isEmpty()) {
            call.resolve();
            return;
        }
        try {
            byte[] bytes = Base64.decode(data, Base64.DEFAULT);
            try (FileOutputStream out = new FileOutputStream(part, true)) {
                out.write(bytes);
            }
            call.resolve();
        } catch (Exception e) {
            call.reject("写入失败：" + e.getMessage());
        }
    }

    @PluginMethod
    public void finish(PluginCall call) {
        String id = call.getString("id");
        File part = id == null ? null : tasks.remove(id);
        if (part == null || !part.exists()) {
            call.reject("保存任务不存在");
            return;
        }
        String filename = safeName(call.getString("filename", "x-archive-" + System.currentTimeMillis()));
        String mime = call.getString("mime", "application/octet-stream");
        String kind = call.getString("kind", "video");
        String album = safeName(call.getString("album", "X 视频保存"));

        Uri uri;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                uri = publishToMediaStore(part, filename, mime, kind, album);
            } else {
                uri = publishLegacy(part, filename, mime, kind, album);
            }
        } catch (Exception e) {
            call.reject("保存失败：" + e.getMessage());
            return;
        } finally {
            //noinspection ResultOfMethodCallIgnored
            part.delete();
        }

        JSObject ret = new JSObject();
        ret.put("uri", uri == null ? "" : uri.toString());
        ret.put("name", filename);
        call.resolve(ret);
    }

    @PluginMethod
    public void abort(PluginCall call) {
        String id = call.getString("id");
        File part = id == null ? null : tasks.remove(id);
        if (part != null && part.exists()) {
            //noinspection ResultOfMethodCallIgnored
            part.delete();
        }
        call.resolve();
    }

    private Uri publishToMediaStore(File src, String name, String mime, String kind, String album) throws IOException {
        ContentResolver resolver = getContext().getContentResolver();
        Uri collection;
        String relative;

        if ("image".equals(kind)) {
            collection = MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY);
            relative = Environment.DIRECTORY_PICTURES;
        } else if ("download".equals(kind)) {
            collection = MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY);
            relative = Environment.DIRECTORY_DOWNLOADS;
        } else {
            collection = MediaStore.Video.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY);
            relative = Environment.DIRECTORY_MOVIES;
        }

        ContentValues values = new ContentValues();
        values.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
        values.put(MediaStore.MediaColumns.MIME_TYPE, mime);
        values.put(MediaStore.MediaColumns.RELATIVE_PATH, relative + "/" + album);
        values.put(MediaStore.MediaColumns.IS_PENDING, 1);

        Uri uri = resolver.insert(collection, values);
        if (uri == null) throw new IOException("系统没有创建媒体文件");

        try {
            try (OutputStream out = resolver.openOutputStream(uri)) {
                if (out == null) throw new IOException("无法打开输出流");
                copy(src, out);
            }
            values.clear();
            values.put(MediaStore.MediaColumns.IS_PENDING, 0);
            resolver.update(uri, values, null, null);
            return uri;
        } catch (Exception e) {
            resolver.delete(uri, null, null);
            if (e instanceof IOException) throw (IOException) e;
            throw new IOException(e.getMessage(), e);
        }
    }

    private Uri publishLegacy(File src, String name, String mime, String kind, String album) throws IOException {
        String type = "image".equals(kind)
                ? Environment.DIRECTORY_PICTURES
                : ("download".equals(kind) ? Environment.DIRECTORY_DOWNLOADS : Environment.DIRECTORY_MOVIES);
        Context context = getContext();
        File base = context.getExternalFilesDir(type);
        if (base == null) base = context.getFilesDir();
        File dir = new File(base, album);
        if (!dir.exists() && !dir.mkdirs()) throw new IOException("无法创建保存目录");
        File outFile = new File(dir, name);
        try (OutputStream out = new FileOutputStream(outFile)) {
            copy(src, out);
        }
        MediaScannerConnection.scanFile(context, new String[]{outFile.getAbsolutePath()}, new String[]{mime}, null);
        return Uri.fromFile(outFile);
    }

    private static void copy(File src, OutputStream out) throws IOException {
        try (InputStream in = new FileInputStream(src)) {
            byte[] buffer = new byte[128 * 1024];
            int read;
            while ((read = in.read(buffer)) > 0) {
                out.write(buffer, 0, read);
            }
            out.flush();
        }
    }

    private static String safeName(String name) {
        if (name == null) return "x-archive";
        return name.replace('/', '_').replace('\\', '_').replace("..", "_").trim();
    }
}
