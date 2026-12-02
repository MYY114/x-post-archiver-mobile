package com.myy114.xarchive;

import android.graphics.Color;
import android.os.Bundle;
import android.view.View;
import android.webkit.WebView;

import androidx.activity.OnBackPressedCallback;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    private boolean backPending = false;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(MediaSaverPlugin.class);
        super.onCreate(savedInstanceState);

        // 安卓实体返回键先交给网页处理：关查看器 / 关面板 / 回保存页，
        // 网页明确返回 false 时才真正退出 App。
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (backPending) return;
                WebView webView = getBridge() == null ? null : getBridge().getWebView();
                if (webView == null) {
                    finish();
                    return;
                }
                backPending = true;
                webView.evaluateJavascript(
                    "(function(){try{return window.handleNativeBack&&window.handleNativeBack()===true}catch(e){return false}})()",
                    value -> {
                        backPending = false;
                        if (!"true".equals(value)) finish();
                    });
            }
        });

        // Android 15 起默认边到边，WebView 会顶到状态栏下面。
        // 这里把系统栏和挖孔让出来，背景保持深色，看起来就是一条同色留白。
        final View webView = getBridge().getWebView();
        webView.setBackgroundColor(Color.parseColor("#08080A"));

        ViewCompat.setOnApplyWindowInsetsListener(webView, (v, insets) -> {
            Insets bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout()
            );
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom);
            return insets;
        });
    }
}
