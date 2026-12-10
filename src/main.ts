import { mount } from 'svelte';
import '@fontsource-variable/mulish';
import './app.css';
import App from './ui/App.svelte';

mount(App, { target: document.getElementById('app')! });
